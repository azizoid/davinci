import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { alignedAudioFilter, ANALYSIS_SAMPLE_RATE, AUDIO_ANALYSIS_MANIFEST, createAudioAnalysisManifest, proveLegacyAudioMapping } from "./audio-alignment.mjs";
import { measurePauseEvidence, writeAudioCutReviews } from "./audio-review.mjs";
import { parseCaptionCues, trackDeliveryChecks, verifyCaptionCues, verifyEditPlan, verifyFcpXml, verifyProjectExport, verifyRender, verifyResolveSnapshot, verifyReviewCoverage, verifySavedPauseProtection } from "./delivery-checks.mjs";
import { DRT, dialogueFile, finishResolve, resolveVoice, verifyNative } from "./drt.mjs";
import { buildCodexRequest, buildEditorialView, createEditorialPlan, finalizeEditorialPlan, validateRanges } from "./editor.mjs";
import { editorialSettings } from "./editorial-providers.mjs";
import { prepareEditMedia } from "./edit-media.mjs";
import { createFcpXml, FINAL_CUT_BUNDLE } from "./fcpxml.mjs";
import { buildEditPlan, buildObservations, buildPauseCandidates, buildSrt, pictureDurationSeconds, upgradeEditPlan } from "./plan.mjs";
import { extractAnalysisAudio, probeAudioAlignment, probeMedia, probeVideoTiming, selectDialogueTrack } from "./probe.mjs";
import { meaningFindings } from "./render-review.mjs";
import { previewIdentity, reviewAndRepair } from "./repair.mjs";
import { discoverMusicTrack, renderFinalMedia } from "./render.mjs";
import { createResolveRequest, executeResolve, resolveBridgeEndpoint } from "./resolve-client.mjs";
import { ensureDir, fileExists, listFiles, redactProviderSecrets, sha256, slugify, writeJson, writeText } from "./runtime.mjs";
import { normalizeTranscript, transcribeAudio } from "./transcribe.mjs";
import { jobIdentifiers, jobWorkspace, publishJob, readJob, storeSource, verifyJobEditMedia, verifyJobSource, withdrawPublication } from "./workspace.mjs";

const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".m4v", ".mkv", ".avi"]);
const RESOLVE_TIMELINE = "resolve/timeline.fcpxml";
const FINAL_CUT_XML = join(FINAL_CUT_BUNDLE, "Info.fcpxml");

function requireMediaRights() {
  if (process.env.WORKSPACE_RIGHTS_ATTESTED !== "true") {
    throw new Error("Set WORKSPACE_RIGHTS_ATTESTED=true in .env after confirming you have permission to process this recording.");
  }
}

function newJob(workspace, source, settings, parentJobId) {
  return {
    schema_version: "1.0",
    job_id: workspace.jobId,
    project_id: workspace.projectSlug,
    source,
    settings: settings.resolve_mode === "drt" ? { ...settings, resolve_voice: resolveVoice() } : settings,
    profile: "polished-talking-head-v2",
    states: [],
    ...(parentJobId ? { replan_of: parentJobId } : {}),
  };
}

function requestedJob(root, options, command) {
  if (!options.project || !options.job) throw new Error(`${command} requires --project and --job.`);
  return jobWorkspace(root, slugify(options.project), options.job);
}

function readJson(path) {
  return readFile(path, "utf8").then(JSON.parse);
}

async function checkpoint(workspace, job, state) {
  job.state = state;
  job.last_successful_state = state;
  job.states ??= [];
  job.states.push({ state, at: new Date().toISOString() });
  delete job.error;
  await writeJson(workspace.manifestPath, job);
}

async function runJob(workspace, initialJob, execute) {
  await ensureDir(workspace.jobPath);
  const lock = join(workspace.jobPath, ".active");
  await mkdir(lock).catch((error) => {
    if (error.code === "EEXIST") throw new Error(`Job ${workspace.jobId} is already active. If the prior process stopped, remove ${lock} before retrying.`);
    throw error;
  });
  let job = initialJob;
  try {
    job ??= await readJob(workspace);
    return await execute(job);
  } catch (error) {
    if (!job || ["delivered", "dry_run_complete"].includes(job.state)) throw error;
    job.state = "failed";
    job.states ??= [];
    job.states.push({ state: "failed", at: new Date().toISOString() });
    job.error = { message: redactProviderSecrets(error.message).slice(0, 1000) };
    try {
      await writeJson(workspace.manifestPath, job);
    } catch (saveError) {
      console.warn(`Could not record job failure: ${saveError.message}`);
    }
    throw error;
  } finally {
    await rmdir(lock);
  }
}

async function describeAnalysisMedia(workspace, job, { probe, sourceTiming }) {
  const editMedia = job.edit_media;
  const editPath = join(workspace.projectPath, editMedia.path);
  const alignment = await probeAudioAlignment(editPath, probe.video.stream_index, probe.audio.stream_index);
  const duration = alignment.picture_duration_s;
  return {
    source: job.source, editMedia, editPath, alignment, sourceTiming,
    probe: {
      ...probe,
      format: { ...probe.format, duration_s: duration },
      video: { ...probe.video, duration_s: duration },
    },
  };
}

async function analysisFromRaw(raw, media, manifest, workspace) {
  const { probe, alignment, sourceTiming } = media;
  const duration = Math.min(sourceTiming.duration_s, alignment.picture_duration_s);
  const transcript = normalizeTranscript(raw, { origin: manifest.raw_transcript_origin_s, duration });
  const evidence = await measurePauseEvidence(
    join(workspace.analysisPath, "audio.wav"), buildPauseCandidates(transcript), manifest, media,
  );
  return { transcript, probe, alignment, manifest, sourceTiming, observations: buildObservations(transcript, probe, evidence) };
}

async function makeAnalysisManifest(workspace, media, transform, origin) {
  return {
    ...await createAudioAnalysisManifest(join(workspace.analysisPath, "audio.wav"), {
      ...media, transform, rawTranscriptOrigin: origin,
    }),
    raw_transcript_sha256: await sha256(join(workspace.analysisPath, "transcript.raw.json")),
  };
}

async function loadAnalysis(workspace, media, cachedWorkspace, cachedJob) {
  const saved = await readFile(join(cachedWorkspace.analysisPath, AUDIO_ANALYSIS_MANIFEST));
  const expectedHash = cachedJob.audio_analysis_manifest_sha256;
  if (expectedHash != null && createHash("sha256").update(saved).digest("hex") !== expectedHash) {
    throw new Error("The audio analysis manifest differs from the saved job. Use replan to rebuild the analysis.");
  }
  const manifest = JSON.parse(saved);
  if (cachedWorkspace.analysisPath !== workspace.analysisPath) {
    for (const name of ["transcript.raw.json", "audio.wav"]) {
      await copyFile(join(cachedWorkspace.analysisPath, name), join(workspace.analysisPath, name));
    }
  }
  const transform = alignedAudioFilter(media.alignment, ANALYSIS_SAMPLE_RATE);
  const origin = manifest.raw_transcript_origin_s;
  const roundedOffset = (transform.applied_pad_samples - transform.applied_trim_samples) / ANALYSIS_SAMPLE_RATE;
  if (origin !== 0 && origin !== roundedOffset) throw new Error("Saved transcript origin does not match the audio alignment.");
  if (!isDeepStrictEqual(manifest, await makeAnalysisManifest(workspace, media, transform, origin))) {
    throw new Error("Saved audio analysis manifest or WAV does not match the verified media.");
  }
  const raw = await readJson(join(workspace.analysisPath, "transcript.raw.json"));
  const analysis = await analysisFromRaw(raw, media, manifest, workspace);
  // Jobs written before manifest pinning saved the normalized words and events separately.
  if (expectedHash == null) {
    const savedTranscript = await readJson(join(cachedWorkspace.analysisPath, "transcript.normalized.json"));
    if (!isDeepStrictEqual(analysis.transcript, savedTranscript)) {
      throw new Error("The audio analysis manifest disagrees with the saved transcript timing. Use replan to rebuild the analysis.");
    }
  }
  return analysis;
}

async function saveAnalysis(workspace, job, { transcript, probe, observations, sourceTiming, manifest }) {
  const probePath = join(workspace.analysisPath, "media-probe.json");
  const timingPath = join(workspace.analysisPath, "source-video-timing.json");
  await writeJson(probePath, probe);
  await writeJson(timingPath, sourceTiming);
  job.edit_probe_sha256 = await sha256(probePath);
  job.source_video_timing_sha256 = await sha256(timingPath);
  await writeJson(join(workspace.analysisPath, "transcript.normalized.json"), transcript);
  await writeJson(join(workspace.analysisPath, "word-timeline.json"), buildWordTimeline(transcript));
  await writeJson(join(workspace.analysisPath, "observations.json"), observations);
  const manifestPath = join(workspace.analysisPath, AUDIO_ANALYSIS_MANIFEST);
  await writeJson(manifestPath, manifest);
  job.audio_analysis_manifest_sha256 = await sha256(manifestPath);
}

async function createAnalysis(workspace, media, options, originalPath) {
  await ensureDir(workspace.analysisPath);
  const audioPath = join(workspace.analysisPath, "audio.wav");
  const transform = await extractAnalysisAudio(media.editPath, audioPath, media.alignment.audio_stream_index, media.alignment);
  let raw;
  if (options.dryRun) {
    raw = options.mockTranscript ? await readJson(options.mockTranscript) : { words: [] };
    raw.offline_dry_run = true;
  } else {
    const keyterms = await loadTranscriptionKeyterms(originalPath, options.keyterms);
    raw = await transcribeAudio(audioPath, { provider: options.transcriber, mockPath: options.mockTranscript, keyterms });
  }
  await writeJson(join(workspace.analysisPath, "transcript.raw.json"), raw);
  return analysisFromRaw(raw, media, await makeAnalysisManifest(workspace, media, transform, 0), workspace);
}

async function reuseAnalysis(previous, previousJob, workspace, job, media) {
  await ensureDir(workspace.analysisPath);
  const previousManifest = join(previous.analysisPath, AUDIO_ANALYSIS_MANIFEST);
  if (previousJob.audio_analysis_manifest_sha256 != null || await fileExists(previousManifest)) {
    return loadAnalysis(workspace, media, previous, previousJob);
  }

  const legacyMedia = previousJob.edit_media;
  if (legacyMedia && (legacyMedia.path !== media.editMedia.path || legacyMedia.sha256 !== media.editMedia.sha256)) {
    throw new Error("The editing media used for the previous analysis could not be verified.");
  }
  const sourcePath = legacyMedia ? media.editPath : join(workspace.projectPath, job.source.path);
  const origin = await proveLegacyAudioMapping({
    sourcePath, editPath: media.editPath, alignment: media.alignment,
    legacyWavPath: join(previous.analysisPath, "audio.wav"),
    sourceAudioIndex: (legacyMedia ? media.alignment.audio_stream_index : job.settings.dialogue_track?.stream_index)
      ?? media.alignment.audio_stream_index,
    legacyAudioIndex: legacyMedia?.audio_stream_index ?? previousJob.settings?.dialogue_track?.stream_index,
  });
  if (origin === null) throw new Error("Could not verify a constant time shift from the saved analysis WAV to the selected dialogue.");
  const transform = await extractAnalysisAudio(
    media.editPath, join(workspace.analysisPath, "audio.wav"), media.alignment.audio_stream_index, media.alignment,
  );
  const rawPath = join(workspace.analysisPath, "transcript.raw.json");
  await copyFile(join(previous.analysisPath, "transcript.raw.json"), rawPath);
  return analysisFromRaw(await readJson(rawPath), media, await makeAnalysisManifest(workspace, media, transform, origin), workspace);
}

async function inspectSourceVideo(workspace, source, sourceProbe) {
  const path = join(workspace.projectPath, source.path);
  sourceProbe ??= await probeMedia(path);
  const timing = await probeVideoTiming(path, sourceProbe.video.stream_index);
  return { sourceProbe, sourceTiming: { ...timing, source_sha256: source.sha256 } };
}

async function prepareJobMedia(workspace, job, { verifiedEditMedia, previousEditMedia, requestedOrdinal } = {}) {
  const sourceProbe = await probeMedia(join(workspace.projectPath, job.source.path));
  job.settings.dialogue_track ??= selectDialogueTrack(sourceProbe.audio_streams, requestedOrdinal);
  const { sourceTiming } = await inspectSourceVideo(workspace, job.source, sourceProbe);
  // Replan can reuse a previous conversion only if it matches the freshly measured cadence.
  if (previousEditMedia && (sourceTiming.cadence === "cfr" || previousEditMedia.kind === "cfr")) {
    verifiedEditMedia = await verifyJobEditMedia(workspace, job.source, previousEditMedia, { sourceVerified: true }).catch(() => null);
  }
  const { probe, ...editMedia } = await prepareEditMedia(workspace, job.source, sourceProbe, {
    timing: sourceTiming, verifiedEditMedia, dialogueTrack: job.settings.dialogue_track,
  });
  job.edit_media = editMedia;
  await writeJson(workspace.manifestPath, job);
  return {
    probe: { ...probe, video: { ...probe.video, presentation_duration_s: sourceTiming.duration_s } },
    sourceTiming,
  };
}

function validateMode(mode) {
  if (!["drt", "fcpxml", "bridge"].includes(mode)) throw new Error(`Unsupported resolve mode '${mode}'. Use 'drt', 'fcpxml' or 'bridge'.`);
  return mode;
}

function pacingMode(options) {
  const pacing = options.pacing ?? process.env.PACING ?? "tight";
  if (!["natural", "tight"].includes(pacing)) throw new Error("Use --pacing tight or natural.");
  return pacing;
}

function validateTarget(target) {
  if (!["both", "resolve", "final-cut-pro"].includes(target)) {
    throw new Error(`Unknown export target '${target}'. Use final-cut-pro, resolve, or both.`);
  }
  return target;
}

function timelineFiles(outputPath, target) {
  return {
    resolveXml: target !== "final-cut-pro" ? join(outputPath, RESOLVE_TIMELINE) : undefined,
    bundleXml: target !== "resolve" ? join(outputPath, FINAL_CUT_XML) : undefined,
  };
}

function hostDataRoot(root) {
  const hostRoot = root === "/video-data" ? process.env.HOST_PROJECT_ROOT : root;
  if (!hostRoot) throw new Error("HOST_PROJECT_ROOT is required to link the FCPXML timeline to media on the host.");
  return hostRoot;
}

export async function runEdit(root, options, projectRoot = root) {
  requireMediaRights();
  const target = validateTarget(options.target ?? process.env.EXPORT_TARGET ?? "both");
  const mode = options.dryRun || target === "final-cut-pro" ? "fcpxml" : validateMode(options.resolveMode || process.env.RESOLVE_MODE || "drt");
  const source = options.source ? resolve(options.source) : await discoverSource(projectRoot, root);
  if (!(await fileExists(source))) throw new Error(`Source file does not exist: ${source}`);
  // Check planning configuration before a potentially billable transcription.
  const editor = editorialSettings(options.dryRun ? "heuristic" : options.editorProvider, options.editorModel);
  const workspace = jobWorkspace(root, slugify(options.project || basename(source, extname(source))));
  const sourceRef = await storeSource(workspace, source);
  const settings = { editor, pacing: pacingMode(options), export_target: target, resolve_mode: mode, render_final: Boolean(options.renderFinal), dry_run: Boolean(options.dryRun), captions: Boolean(options.captions) };
  const job = newJob(workspace, sourceRef, settings);
  return runJob(workspace, job, async () => {
    await checkpoint(workspace, job, "ingested");
    console.log(`[${job.job_id}] editing ${sourceRef.path}`);
    if (settings.render_final && !settings.dry_run && mode !== "bridge") {
      job.settings.music_path = await discoverMusicTrack(root, options.music);
    }
    const prepared = await prepareJobMedia(workspace, job, { requestedOrdinal: options.audioTrack });
    const media = await describeAnalysisMedia(workspace, job, prepared);
    const analysis = await createAnalysis(workspace, media, options, source);
    await saveAnalysis(workspace, job, analysis);
    await checkpoint(workspace, job, "analyzed");
    return planAndDeliver(root, workspace, job, analysis, options.resolve);
  });
}

export async function runReplan(root, options) {
  if (options.dryRun) throw new Error("--dry-run is only available for edit.");
  requireMediaRights();
  const previous = requestedJob(root, options, "replan");
  const previousJob = await readJob(previous);
  if (options.reuseEditorial && awaitingCodex(previousJob)) {
    throw new Error("This job is waiting for Codex. Submit its response and run resume before reusing the plan.");
  }
  const provider = options.editorProvider ?? process.env.EDITOR_PROVIDER;
  if (previousJob.settings?.dry_run && provider !== "heuristic") {
    throw new Error("A dry run may contain a mock transcript. Run a fresh edit for hosted planning.");
  }
  const target = validateTarget(options.target ?? previousJob.settings?.export_target ?? process.env.EXPORT_TARGET ?? "both");
  if (options.reuseEditorial && (options.editorProvider || options.editorModel)) {
    throw new Error("--reuse-editorial uses the saved model decisions. Omit provider and model overrides.");
  }
  const editor = options.reuseEditorial ? previousJob.settings.editor : editorialSettings(provider, options.editorModel);
  const mode = previousJob.settings?.dry_run || target === "final-cut-pro" ? "fcpxml"
    : validateMode(options.resolveMode ?? previousJob.settings?.resolve_mode ?? process.env.RESOLVE_MODE ?? "drt");
  const source = await verifyJobSource(previous, previousJob.source);
  const workspace = jobWorkspace(root, previous.projectSlug);
  const captions = options.captions ?? previousJob.settings?.captions ?? true;
  const job = newJob(workspace, source, { editor, pacing: pacingMode(options), export_target: target, resolve_mode: mode, render_final: false, dry_run: Boolean(previousJob.settings?.dry_run), captions }, previous.jobId);
  return runJob(workspace, job, async () => {
    const previousTrack = previousJob.settings?.dialogue_track;
    if (previousTrack) job.settings.dialogue_track = previousTrack;
    const prepared = await prepareJobMedia(workspace, job, { previousEditMedia: previousTrack && previousJob.edit_media });
    const media = await describeAnalysisMedia(workspace, job, prepared);
    let analysis;
    try {
      analysis = await reuseAnalysis(previous, previousJob, workspace, job, media);
    } catch (reuseError) {
      if (previousJob.settings?.dry_run || options.reuseEditorial) throw reuseError;
      console.warn(`[${job.job_id}] saved analysis could not be verified, transcribing again: ${reuseError.message}`);
      try {
        analysis = await createAnalysis(workspace, media, options, source.original_path ?? media.editPath);
      } catch (error) {
        throw new Error(`Could not verify saved analysis and fresh transcription failed: ${error.message}`, { cause: error });
      }
    }
    await saveAnalysis(workspace, job, analysis);
    await checkpoint(workspace, job, "analyzed");
    if (!options.reuseEditorial) return planAndDeliver(root, workspace, job, analysis, options.resolve);
    const saved = await readJson(join(previous.planPath, "editorial-plan.json"));
    const { phrases } = buildEditorialView(analysis.transcript, analysis.observations);
    const editorialPlan = validateRanges(saved, Math.ceil(pictureDurationSeconds(analysis.probe) * 1000), phrases);
    await saveEditorialPlan(workspace, job, editorialPlan);
    return deliver(root, workspace, job, analysis, editorialPlan, options.resolve);
  });
}

function protectedPassages(editPlan, editorial) {
  return [editPlan, editorial].flatMap((plan) => [...(plan.review_ranges || []), ...(plan.protected_ranges || [])]);
}

async function checkSavedReviewCoverage(workspace, editorialPlan) {
  const editPlanPath = join(workspace.planPath, "edit-plan.json");
  if (!(await fileExists(editPlanPath))) return;
  const editPlan = await readJson(editPlanPath);
  const probe = await readJson(join(workspace.analysisPath, "media-probe.json"));
  const reviewRanges = protectedPassages(editPlan, editorialPlan);
  try {
    verifyReviewCoverage(editPlan, reviewRanges, probe);
  } catch (error) {
    const checks = trackDeliveryChecks(join(workspace.jobPath, "validation", "qc-report.json"), workspace.jobId);
    await checks.check("review_coverage", () => { throw error; });
  }
}

export async function runResume(root, options) {
  if (options.dryRun) throw new Error("--dry-run is only available for edit.");
  if (options.editorProvider !== undefined || options.editorModel !== undefined) {
    throw new Error("Resume uses the saved editorial plan. Use replan to change the provider or model.");
  }
  if (options.target !== undefined) throw new Error("Resume uses the saved export target. Use replan --target to choose a different editor.");
  const workspace = requestedJob(root, options, "resume");
  if (!(await fileExists(workspace.manifestPath))) throw new Error(`No saved job ${workspace.jobId} in project ${workspace.projectSlug}.`);
  return runJob(workspace, null, async (job) => {
    job.settings ??= { resolve_mode: "fcpxml", render_final: false, dry_run: false };
    const complete = job.delivery && ["delivered", "dry_run_complete"].includes(job.state);
    const checks = complete ? null : await prepareResumeChecks(workspace, job);
    job.source = await verifyJobSource(workspace, job.source);
    const verifiedEditMedia = job.edit_media
      ? await verifyJobEditMedia(workspace, job.source, job.edit_media, { sourceVerified: true }) : null;
    if (complete) return job.delivery;
    // Before target selection, jobs always included Resolve. Retain any recorded bundle.
    job.settings.export_target ??= job.delivery?.final_cut_pro_path ? "both" : "resolve";
    const editorialPath = join(workspace.planPath, "editorial-plan.json");
    const pending = awaitingCodex(job);
    if (!pending && !(await fileExists(editorialPath))) {
      throw new Error(`Job ${job.job_id} has no saved editorial plan. Use replan to reuse its saved analysis, or edit again if transcription did not finish.`);
    }
    if (job.edit_media) {
      const savedHash = (name) => sha256(join(workspace.analysisPath, name)).catch(() => null);
      if (!job.edit_probe_sha256 || !job.source_video_timing_sha256
        || await savedHash("media-probe.json") !== job.edit_probe_sha256
        || await savedHash("source-video-timing.json") !== job.source_video_timing_sha256) {
        throw new Error("Could not verify the saved editing probe or source picture timing. Use replan to rebuild the edit.");
      }
    }
    if (!verifiedEditMedia || !(await fileExists(join(workspace.analysisPath, AUDIO_ANALYSIS_MANIFEST)))) {
      if (!pending) await checkSavedReviewCoverage(workspace, await readJson(editorialPath));
      throw new Error(`Job ${job.job_id} has historical analysis without a verified picture clock. Use replan to create a revision with verified alignment.`);
    }
    const prepared = await prepareJobMedia(workspace, job, { verifiedEditMedia });
    const media = await describeAnalysisMedia(workspace, job, prepared);
    const analysis = await loadAnalysis(workspace, media, workspace, job);
    if (pending) {
      const responsePath = join(workspace.planPath, "codex-response.json");
      if (!(await fileExists(responsePath))) return prepareCodexHandoff(root, workspace, job, analysis);
      const editorial = await readCodexPlan(responsePath, job, analysis);
      await saveEditorialPlan(workspace, job, editorial);
      return deliver(root, workspace, job, analysis, editorial, options.resolve);
    }
    const savedEditorial = await readJson(editorialPath);
    const { transcript, observations, probe, sourceTiming } = analysis;
    let editorial;
    try {
      const { phrases } = buildEditorialView(transcript, observations);
      editorial = validateRanges(savedEditorial, Math.ceil(pictureDurationSeconds(probe) * 1000), phrases);
    } catch (error) {
      throw new Error(`Saved editorial plan is invalid: ${error.message} Use replan to create a new revision from the saved analysis.`, { cause: error });
    }
    if (job.delivery) {
      const editPlan = upgradeEditPlan(await readJson(join(workspace.planPath, "edit-plan.json")));
      if (editPlan.plan_id !== job.job_id) throw new Error("Saved edit plan belongs to a different job.");
      // Rebuild only the private draft if an older job stopped just before publication.
      if (needsReview(job, editPlan, editorial)) return deliver(root, workspace, job, analysis, editorial, options.resolve);
      const timing = await checks.check("edit_plan", () => verifyEditPlan(editPlan, probe, sourceTiming, transcript));
      await checks.check("review_coverage", () => verifyReviewCoverage(editPlan, protectedPassages(editPlan, editorial), probe));
      await checks.check("pause_protection", () => verifySavedPauseProtection(editPlan, analysis, editorial, job.settings.pacing));
      let captions = await checkCaptionExport(workspace, job, checks, transcript, editPlan, probe, false);
      const { outputPath } = workspace;
      const hostSourcePath = join(hostDataRoot(root), "projects", workspace.projectSlug, job.edit_media.path);
      const target = validateTarget(job.settings.export_target);
      const { resolveXml, bundleXml } = timelineFiles(outputPath, target);
      await checks.check("fcpxml_handoff", () => verifyFcpXml(resolveXml, editPlan, hostSourcePath, timing.frames, bundleXml, probe));
      const mode = validateMode(job.settings.resolve_mode);
      if (!job.settings.dry_run && mode === "drt") {
        await checks.check("resolve_drt", async () => {
          const saved = job.delivery.treatments.drt;
          const leveler = job.settings.resolve_voice === "fairlight";
          const media = dialogueFile(workspace);
          const planPath = join(workspace.planPath, "edit-plan.json");
          const hostOutput = join(hostDataRoot(root), "projects", workspace.projectSlug, workspace.editPath);
          const verified = await verifyNative(workspace, leveler ? hostSourcePath : join(hostOutput, media), planPath, leveler);
          if (saved.verification.sha256 !== verified.sha256 || saved.plan_sha256 !== await sha256(planPath)
            || saved.voice.sha256 !== (leveler ? job.edit_media.sha256 : await sha256(join(outputPath, media)))) throw new Error("Resolve delivery changed before publication.");
          return verified;
        });
      }
      if (!job.settings.dry_run && mode === "bridge") {
        const request = createResolveRequest(editPlan, jobIdentifiers(workspace, job.edit_media), job.settings.render_final, probe);
        const exportPath = join(outputPath, "resolve", basename(request.target.project_export_path));
        await checks.check("resolve_project_export", () => verifyProjectExport(exportPath));
      }
      if (!job.settings.dry_run && job.settings.render_final) {
        const renderCheck = mode === "bridge" ? "resolve_render" : "preview_render";
        await checks.check(renderCheck, () => verifyRender(join(outputPath, "final.mp4"), timing));
        captions = await checkRenderedTimeline(workspace, checks, job, editPlan, analysis, captions, timing);
      }
      await checks.finish();
      await writeDelivery(workspace, job.delivery, captions, target);
      await finish(workspace, job);
      return job.delivery;
    }
    return deliver(root, workspace, job, analysis, editorial, options.resolve);
  });
}

function awaitingCodex(job) {
  return job.settings?.editor?.provider === "codex" && job.last_successful_state === "awaiting_codex";
}

async function prepareCodexHandoff(root, workspace, job, analysis) {
  const { projectSlug, jobId } = workspace;
  const hostJob = join(hostDataRoot(root), "projects", projectSlug, ".work", jobId);
  const request = buildCodexRequest(jobId, analysis);
  await ensureDir(workspace.planPath);
  await writeText(join(workspace.analysisPath, "codex-request.md"), request);
  if (job.state !== "awaiting_codex") await checkpoint(workspace, job, "awaiting_codex");
  return {
    status: "awaiting_codex", project_id: projectSlug, job_id: jobId,
    request_path: join(hostJob, "analysis", "codex-request.md"),
    response_path: join(hostJob, "plan", "codex-response.json"),
  };
}

async function readCodexPlan(path, job, { transcript, observations, probe }) {
  try {
    const response = await readJson(path);
    if (response?.job_id !== job.job_id) throw new Error(`Expected job_id ${job.job_id}.`);
    const { phrases } = buildEditorialView(transcript, observations);
    return finalizeEditorialPlan(response, job.settings.editor, Math.ceil(pictureDurationSeconds(probe) * 1000), phrases);
  } catch (error) {
    const reason = error instanceof SyntaxError ? "Invalid JSON." : error.message;
    throw new Error(`${reason} Correct codex-response.json and retry resume --project ${job.project_id} --job ${job.job_id}.`, { cause: error });
  }
}

async function planAndDeliver(root, workspace, job, analysis, bridgeOverride) {
  const { provider, model } = job.settings.editor;
  if (provider === "codex") {
    if (bridgeOverride) job.settings.resolve_bridge_origin = resolveBridgeEndpoint(bridgeOverride).origin;
    return prepareCodexHandoff(root, workspace, job, analysis);
  }
  const { transcript, observations, probe } = analysis;
  console.log(`[${workspace.jobId}] selecting content with ${provider} (${model})`);
  const editorialPlan = await createEditorialPlan(transcript, observations, probe, provider, model);
  await saveEditorialPlan(workspace, job, editorialPlan);
  return deliver(root, workspace, job, analysis, editorialPlan, bridgeOverride);
}

async function saveEditorialPlan(workspace, job, editorialPlan) {
  await writeJson(join(workspace.planPath, "editorial-plan.json"), editorialPlan);
  await checkpoint(workspace, job, "editorial_planned");
}

function needsReview(job, editPlan, editorial) {
  return !job.settings.dry_run && [editPlan, editorial].some((plan) => plan.review_ranges?.length);
}

async function withdrawDelivery(workspace, job) {
  // A legacy job may have stopped between writing the public inventory,
  // updating the project pointer and recording the delivered checkpoint.
  const archive = join(workspace.jobPath, "withdrawn-output");
  if (await fileExists(workspace.outputPath)) {
    await rename(workspace.outputPath, archive);
  }
  delete job.delivery;
  const inventory = join(archive, "delivery.json");
  if (await fileExists(inventory)) await rename(inventory, join(archive, "previous-delivery.json"));

  await withdrawPublication(workspace);
}

async function deliver(root, workspace, job, analysis, editorialPlan, bridgeOverride) {
  const { transcript, observations, probe, sourceTiming, alignment } = analysis;
  const { planPath, analysisPath, resolvePath } = workspace;
  const settings = job.settings;
  const bridgeUrl = bridgeOverride || settings.resolve_bridge_origin || process.env.RESOLVE_BRIDGE_URL;
  const target = validateTarget(settings.export_target);
  const mode = validateMode(settings.resolve_mode);
  const editMedia = job.edit_media || job.source;
  const identifiers = jobIdentifiers(workspace, editMedia);
  const hostRoot = hostDataRoot(root);
  const hostSourcePath = join(hostRoot, "projects", workspace.projectSlug, editMedia.path);
  const hostOutputPath = join(hostRoot, "projects", workspace.projectSlug, workspace.editPath);
  const checks = trackDeliveryChecks(join(workspace.jobPath, "validation", "qc-report.json"), job.job_id);

  const editPlanPath = join(planPath, "edit-plan.json");
  let editPlan;
  const hasSavedAssembly = await fileExists(editPlanPath);
  if (hasSavedAssembly) {
    editPlan = upgradeEditPlan(await readJson(editPlanPath));
    if (editPlan.plan_id !== job.job_id) throw new Error("Saved edit plan belongs to a different job.");
  } else {
    const compiled = buildEditPlan(transcript, observations, probe, { ...identifiers, pacing: settings.pacing }, editorialPlan);
    editPlan = compiled.editPlan;
    await writeJson(join(planPath, "edit-decision-list.json"), compiled.decisionList);
  }
  const review = needsReview(job, editPlan, editorialPlan);
  if (review) await withdrawDelivery(workspace, job);
  const timing = await checks.check("edit_plan", () => verifyEditPlan(editPlan, probe, sourceTiming, transcript));
  const reviewRanges = protectedPassages(editPlan, editorialPlan);
  await checks.check("review_coverage", () => verifyReviewCoverage(editPlan, reviewRanges, probe));
  if (hasSavedAssembly) {
    await checks.check("pause_protection", () => verifySavedPauseProtection(editPlan, analysis, editorialPlan, settings.pacing));
  } else {
    await writeJson(editPlanPath, editPlan);
  }
  await writeFile(join(analysisPath, "editorial-view.md"), buildEditorialView(transcript, observations).markdown, "utf8");
  const audioPath = join(analysisPath, "audio.wav");
  if (await fileExists(audioPath)) {
    const reviewPath = join(analysisPath, "audio-cut-reviews");
    await ensureDir(reviewPath);
    await writeAudioCutReviews(audioPath, [...(editorialPlan.remove_ranges || []), ...(editorialPlan.review_ranges || [])], transcript.words, reviewPath, writeJson, transcript.timing_markers);
  }

  const outputPath = review ? join(workspace.jobPath, "review-draft") : workspace.outputPath;
  await writeJson(join(outputPath, "chapters.json"), { schema_version: "1.0", chapters: editPlan.chapters });
  let captions = await checkCaptionExport({ outputPath }, job, checks, transcript, editPlan, probe, true);
  const { resolveXml, bundleXml } = timelineFiles(outputPath, target);
  const xml = createFcpXml(editPlan, probe, { hostSourcePath, projectName: review ? `REVIEW DRAFT - ${job.job_id}` : identifiers.projectName });
  if (resolveXml) await writeText(resolveXml, xml);
  if (bundleXml) await writeText(bundleXml, xml);
  await checkpoint(workspace, job, "planned");
  await checks.check("fcpxml_handoff", () => verifyFcpXml(resolveXml, editPlan, hostSourcePath, timing.frames, bundleXml, probe));
  console.log(`[${job.job_id}] planned ${editPlan.segments.length} kept segments`);

  if (review) {
    await checks.finish();
    const draft = {
      job_id: job.job_id, status: "review_required",
      draft_path: join(hostRoot, "projects", workspace.projectSlug, ".work", job.job_id, "review-draft"),
      warnings: ["Meaning is uncertain. Review the saved source ranges and replan before publication."],
    };
    if (captions?.warning) draft.warnings.push(`Caption export skipped: ${captions.warning}`);
    const ranges = [editPlan, editorialPlan].flatMap((plan) => plan.review_ranges || []);
    const unique = new Map(ranges.map((range) => [`${range.start_ms}:${range.end_ms}:${range.reason}`, range]));
    const review_ranges = [...unique.values()];
    await writeJson(join(outputPath, "review.json"), {
      ...draft, review_ranges, timebase: editPlan.timeline_timebase,
      findings: meaningFindings(editPlan, probe, review_ranges, resolveXml ? RESOLVE_TIMELINE : FINAL_CUT_XML),
    });
    await checkpoint(workspace, job, draft.status);
    return draft;
  }

  const delivery = {
    job_id: job.job_id,
    project_id: job.project_id,
    mode,
    status: settings.dry_run ? "dry_run" : "handoff_ready",
    ...(resolveXml && { fcpxml_path: join(hostOutputPath, RESOLVE_TIMELINE) }),
    ...(bundleXml && { final_cut_pro_path: join(hostOutputPath, FINAL_CUT_BUNDLE) }),
    treatments: { fcpxml: { framing: "planned", chapter_markers: editPlan.chapters.length } },
  };
  if (!settings.dry_run && mode === "drt") {
    const drt = await checks.check("resolve_drt", () => finishResolve({
      workspace, plan: editPlan, planPath: editPlanPath, probe, alignment, identifiers, hostOutputPath,
      hostSourcePath, editMedia, voiceMode: settings.resolve_voice,
      source: join(workspace.projectPath, editMedia.path), root, bridgeUrl,
    }));
    delivery.treatments.drt = drt;
    delivery.drt_path = join(hostOutputPath, DRT);
    delivery.status = "resolve_drt_verified";
    await checkpoint(workspace, job, "timeline_verified");
  }
  if (!settings.dry_run && mode === "bridge") {
    if (!bridgeUrl) throw new Error("RESOLVE_BRIDGE_URL is required for bridge mode.");
    const request = createResolveRequest(editPlan, identifiers, settings.render_final, probe);
    await writeJson(join(planPath, "resolve-request.json"), request);
    let result;
    await checks.check("resolve_timeline", async () => {
      result = await executeResolve(request, bridgeUrl, root);
      await writeJson(join(resolvePath, "execution-result.json"), result);
      await writeJson(join(resolvePath, "timeline-snapshot.json"), result.timeline_snapshot || result);
      await checkpoint(workspace, job, "timeline_built");
      return verifyResolveSnapshot(result, editPlan, timing.frame_rate);
    });
    const exportFile = `resolve/${basename(request.target.project_export_path)}`;
    await checks.check("resolve_project_export", () => verifyProjectExport(join(outputPath, exportFile)));
    await checkpoint(workspace, job, "timeline_verified");
    delivery.status = "resolve_timeline_verified";
    delivery.project_export_path = join(hostOutputPath, exportFile);
    delivery.treatments.bridge = result.treatments;
    if (settings.render_final) {
      await checkpoint(workspace, job, "rendered");
      await checks.check("resolve_render", () => verifyRender(join(outputPath, "final.mp4"), timing));
      delivery.status = "resolve_render_verified";
      delivery.render_path = join(hostOutputPath, "final.mp4");
    }
    if (result.voice_isolation?.message) console.warn(`[${job.job_id}] ${result.voice_isolation.message}`);
  } else if (!settings.dry_run && settings.render_final) {
    const renderPath = join(outputPath, "final.mp4");
    await checks.check("preview_render", async () => {
      const render = await renderFinalMedia({
        sourcePath: join(workspace.projectPath, editMedia.path),
        outputPath: renderPath,
        plan: editPlan,
        probe,
        alignment,
        projectAssetsPath: join(outputPath, "assets"),
        musicPath: settings.music_path,
      });
      await writeJson(join(resolvePath, "render-result.json"), render);
      delivery.treatments.preview = render.treatments;
      await checkpoint(workspace, job, "rendered");
      return verifyRender(renderPath, timing);
    });
    job.preview_identity = await previewIdentity(workspace, editPlan);
    if (!delivery.drt_path) delivery.status = "preview_verified";
    delivery.render_path = join(hostOutputPath, "final.mp4");
  }

  if (!settings.dry_run && settings.render_final) {
    // Resume revalidates the saved delivery instead of requesting another render.
    job.delivery = delivery;
    await checkpoint(workspace, job, "render_verified");
    captions = await checkRenderedTimeline(workspace, checks, job, editPlan, analysis, captions, timing);
  }
  await checks.finish();
  await writeDelivery(workspace, delivery, captions, target);
  job.delivery = delivery;
  await finish(workspace, job);
  return delivery;
}

// A failed source check must not leave the previous render marked as reviewed.
async function prepareResumeChecks(workspace, job) {
  const render = job.settings.render_final && !job.settings.dry_run;
  if (!job.delivery && !render) return null;
  const validation = join(workspace.jobPath, "validation");
  if (render) {
    const review = join(validation, "render-review.json");
    if (job.delivery) delete job.delivery.render_review;
    if (await fileExists(review)) {
      const legacy = join(validation, "render-review-legacy.json");
      if (!(await fileExists(join(validation, "repair-history.json"))) && !(await fileExists(legacy))) {
        await copyFile(review, legacy);
      }
      await writeJson(review, { job_id: job.job_id, status: "pending" });
    }
  }
  const reportPath = join(validation, "qc-report.json");
  const previous = await fileExists(reportPath) ? await readJson(reportPath) : null;
  if (render && previous?.job_id === job.job_id && Array.isArray(previous.checks)) {
    previous.status = "pending";
    previous.checks = previous.checks.filter(c => c.name !== "render_review");
    await writeJson(reportPath, previous);
  }
  return trackDeliveryChecks(reportPath, job.job_id, previous);
}

async function checkRenderedTimeline(workspace, checks, job, plan, analysis, captions, timing) {
  const { transcript, probe } = analysis;
  job.delivery.render_review = await checks.check("render_review", async () => {
    const result = await reviewAndRepair({
      workspace, job, plan, analysis, captions, timing,
      refreshCaptions: () => checkCaptionExport(workspace, job, checks, transcript, plan, probe, false),
    });
    captions = result.captions;
    return result.summary;
  });
  return captions;
}

async function checkCaptionExport(workspace, job, checks, transcript, editPlan, probe, createIfMissing) {
  // Jobs written before the captions option always requested the sidecar.
  if (job.settings.captions === false) return null;
  const path = join(workspace.outputPath, "captions.srt");
  let cues = [];
  let fingerprint;
  const result = await checks.check("captions", async () => {
    if (createIfMissing && !(await fileExists(path))) {
      await writeText(path, buildSrt(transcript, editPlan, probe));
    }
    const bytes = await readFile(path);
    fingerprint = createHash("sha256").update(bytes).digest("hex");
    cues = parseCaptionCues(bytes.toString("utf8"));
    return verifyCaptionCues(cues, transcript, editPlan, probe);
  }, { optional: true });
  return {
    fingerprint: fingerprint ?? (result.error?.code === "ENOENT" ? "missing" : "unavailable"),
    cues, warning: result.warning, cueIndex: result.error?.cueIndex,
    missingWordFrame: result.error?.missingWordFrame,
  };
}

async function writeDelivery(workspace, delivery, captions, target) {
  const { job_id, mode, status, treatments } = delivery;
  const outputs = ["chapters.json"];
  const { resolveXml, bundleXml } = timelineFiles(workspace.outputPath, target);
  if (resolveXml) outputs.push(RESOLVE_TIMELINE);
  if (bundleXml) outputs.push(FINAL_CUT_BUNDLE);
  const warnings = [];
  if (captions?.warning) {
    warnings.push("Caption export skipped. See the private validation/qc-report.json for details.");
  } else if (captions) {
    outputs.push("captions.srt");
  }
  const skipped = treatments?.preview?.skipped_chapter_indices?.length;
  if (skipped) {
    const count = `${skipped} preview chapter card${skipped === 1 ? "" : "s"}`;
    warnings.push(`Skipped ${count} that did not fit safely. All chapters remain in chapters.json.`);
  }
  if (delivery.render_review?.findings) {
    const { findings, passes } = delivery.render_review;
    const count = `${findings} unresolved finding${findings === 1 ? "" : "s"}`;
    warnings.push(`Review ${count} after ${passes} pass${passes === 1 ? "" : "es"} in .work/${job_id}/validation/render-review.json.`);
  }
  if (warnings.length) delivery.warnings = warnings;
  else delete delivery.warnings;
  if (delivery.drt_path) {
    outputs.push(DRT);
    if (delivery.treatments.drt.media_file) outputs.push(delivery.treatments.drt.media_file);
  }
  if (delivery.project_export_path) outputs.push(`resolve/${basename(delivery.project_export_path)}`);
  if (delivery.render_path) outputs.push("final.mp4");
  await writeJson(join(workspace.outputPath, "delivery.json"), {
    schema_version: "1.0", job_id, mode, status, outputs, treatments,
    ...(delivery.warnings && { warnings: delivery.warnings }),
  });
}

async function finish(workspace, job) {
  if (job.settings.dry_run) {
    await checkpoint(workspace, job, "dry_run_complete");
    return;
  }
  await checkpoint(workspace, job, "ready_to_publish");
  await publishJob(workspace, job);
  await checkpoint(workspace, job, "delivered");
}

function buildWordTimeline(transcript) {
  return {
    schema_version: "1.0",
    units: "milliseconds",
    words: transcript.words.map((word, index) => {
      const previous = transcript.words[index - 1];
      const next = transcript.words[index + 1];
      return {
        id: word.id,
        text: word.text,
        start_ms: Math.round(word.start_s * 1000),
        end_ms: Math.round(word.end_s * 1000),
        duration_ms: Math.round((word.end_s - word.start_s) * 1000),
        gap_before_ms: previous ? Math.max(0, Math.round((word.start_s - previous.end_s) * 1000)) : null,
        gap_after_ms: next ? Math.max(0, Math.round((next.start_s - word.end_s) * 1000)) : null,
        confidence: word.confidence,
      };
    }),
    timing_markers: transcript.timing_markers || [],
  };
}

async function loadTranscriptionKeyterms(sourcePath, explicitTerms) {
  const terms = new Set((explicitTerms || process.env.TRANSCRIPTION_KEYTERMS || "")
    .split(",")
    .map((term) => term.trim())
    .filter(Boolean));
  const sourceStem = basename(sourcePath, extname(sourcePath));
  const sidecarPath = join(dirname(sourcePath), `${sourceStem}.terms.txt`);
  if (await fileExists(sidecarPath)) {
    const sidecar = await readFile(sidecarPath, "utf8");
    for (const term of sidecar.split(/[\n,;]/u).map((item) => item.trim()).filter(Boolean)) terms.add(term);
  }
  return [...terms].slice(0, 1000);
}

async function discoverSource(projectRoot, dataRoot) {
  const videos = join(projectRoot, "Videos");
  await ensureDir(videos);
  const folders = new Set([videos, dataRoot, join(dataRoot, "work", "inbox")]);
  for (const folder of folders) {
    if (!(await fileExists(folder))) continue;
    const files = await listFiles(folder, VIDEO_EXTENSIONS);
    if (files.length > 1) {
      throw new Error(`More than one video is in ${basename(folder)}. Tell Codex which filename to edit or pass --source with that file.`);
    }
    if (files.length === 1) return files[0];
  }
  throw new Error('No video found. Drop one video with audio into the "Videos" folder and try again.');
}

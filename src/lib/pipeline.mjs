import { copyFile, mkdir, readFile, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";

import { writeAudioCutReviews } from "./audio-review.mjs";
import { trackDeliveryChecks, verifyEditPlan, verifyFcpXml, verifyProjectExport, verifyRender, verifyResolveSnapshot } from "./delivery-checks.mjs";
import { createEditorialPlan } from "./editor.mjs";
import { analysisAudioMatches } from "./dialogue-track.mjs";
import { prepareEditMedia } from "./edit-media.mjs";
import { createFcpXml } from "./fcpxml.mjs";
import { buildEditPlan, buildObservations, buildSrt, sourceFrameCount, upgradeEditPlan } from "./plan.mjs";
import { extractAnalysisAudio, probeMedia, probeVideoTiming, selectDialogueTrack } from "./probe.mjs";
import { discoverMusicTrack, renderFinalMedia } from "./render.mjs";
import { createResolveRequest, executeResolve } from "./resolve-client.mjs";
import { ensureDir, fileExists, listFiles, parseRational, sha256, slugify, writeJson } from "./runtime.mjs";
import { normalizeTranscript, transcribeAudio } from "./transcribe.mjs";
import { jobIdentifiers, jobWorkspace, publishJob, readJob, storeSource, verifyJobEditMedia, verifyJobSource } from "./workspace.mjs";

const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".m4v", ".mkv", ".avi"]);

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
    settings,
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
    let message = error.message;
    for (const secret of [process.env.OPENAI_API_KEY, process.env.ELEVENLABS_API_KEY]) {
      if (secret) message = message.replaceAll(secret, "[redacted]");
    }
    job.error = { message: message.slice(0, 1000) };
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

async function loadAnalysis(workspace) {
  const path = workspace.analysisPath;
  const normalizedPath = join(path, "transcript.normalized.json");
  const transcript = (await fileExists(normalizedPath))
    ? await readJson(normalizedPath)
    : normalizeTranscript(await readJson(join(path, "transcript.raw.json")));
  const probe = await readJson(join(path, "media-probe.json"));
  const observationsPath = join(path, "observations.json");
  const observations = (await fileExists(observationsPath))
    ? await readJson(observationsPath)
    : buildObservations(transcript, probe);
  const sourceTimingPath = join(path, "source-video-timing.json");
  const sourceTiming = (await fileExists(sourceTimingPath)) ? await readJson(sourceTimingPath) : null;
  return { transcript, probe, observations, sourceTiming };
}

async function saveAnalysis(workspace, job, { transcript, probe, observations, sourceTiming }) {
  const probePath = join(workspace.analysisPath, "media-probe.json");
  const timingPath = join(workspace.analysisPath, "source-video-timing.json");
  await writeJson(probePath, probe);
  await writeJson(timingPath, sourceTiming);
  job.edit_probe_sha256 = await sha256(probePath);
  job.source_video_timing_sha256 = await sha256(timingPath);
  await writeJson(join(workspace.analysisPath, "transcript.normalized.json"), transcript);
  await writeJson(join(workspace.analysisPath, "word-timeline.json"), buildWordTimeline(transcript));
  await writeJson(join(workspace.analysisPath, "observations.json"), observations);
}

async function inspectSourceVideo(workspace, source, sourceProbe) {
  const path = join(workspace.projectPath, source.path);
  sourceProbe ??= await probeMedia(path);
  const timing = await probeVideoTiming(path, sourceProbe.video.stream_index);
  return { sourceProbe, sourceTiming: { ...timing, source_sha256: source.sha256 } };
}

async function prepareJobMedia(workspace, job, { pinned, requestedOrdinal } = {}) {
  const sourceProbe = await probeMedia(join(workspace.projectPath, job.source.path));
  job.settings.dialogue_track ??= selectDialogueTrack(sourceProbe.audio_streams, requestedOrdinal);
  const { sourceTiming } = await inspectSourceVideo(workspace, job.source, sourceProbe);
  const { probe, ...editMedia } = await prepareEditMedia(workspace, job.source, sourceProbe, {
    timing: sourceTiming, pinned, dialogueTrack: job.settings.dialogue_track,
  });
  job.edit_media = editMedia;
  await writeJson(workspace.manifestPath, job);
  return {
    probe: { ...probe, video: { ...probe.video, presentation_duration_s: sourceTiming.duration_s } },
    sourceTiming,
    sourceProbe,
  };
}

async function transcribeForJob(workspace, sourcePath, audioPath, options) {
  const keyterms = await loadTranscriptionKeyterms(sourcePath, options.keyterms);
  const rawTranscript = await transcribeAudio(audioPath, { provider: options.transcriber, mockPath: options.mockTranscript, keyterms });
  await writeJson(join(workspace.analysisPath, "transcript.raw.json"), rawTranscript);
  return normalizeTranscript(rawTranscript);
}

function validateMode(mode) {
  if (mode !== "fcpxml" && mode !== "bridge") throw new Error(`Unsupported resolve mode '${mode}'. Use 'fcpxml' or 'bridge'.`);
  return mode;
}

export async function runEdit(root, options, projectRoot = root) {
  requireMediaRights();
  const mode = validateMode(options.resolveMode || process.env.RESOLVE_MODE || "fcpxml");
  const source = options.source ? resolve(options.source) : await discoverSource(projectRoot, root);
  if (!(await fileExists(source))) throw new Error(`Source file does not exist: ${source}`);
  const workspace = jobWorkspace(root, slugify(options.project || basename(source, extname(source))));
  const sourceRef = await storeSource(workspace, source);
  const settings = { resolve_mode: mode, render_final: Boolean(options.renderFinal), dry_run: Boolean(options.dryRun) };
  const job = newJob(workspace, sourceRef, settings);
  return runJob(workspace, job, async () => {
    await checkpoint(workspace, job, "ingested");
    console.log(`[${job.job_id}] editing ${sourceRef.path}`);
    const { probe, sourceTiming } = await prepareJobMedia(workspace, job, { requestedOrdinal: options.audioTrack });
    if (settings.render_final && !settings.dry_run && mode === "fcpxml") {
      settings.music_path = await discoverMusicTrack(root, options.music);
    }
    const projectSource = join(workspace.projectPath, job.edit_media.path);
    const audioPath = join(workspace.analysisPath, "audio.wav");
    await ensureDir(workspace.analysisPath);
    await extractAnalysisAudio(projectSource, audioPath, job.edit_media.audio_stream_index);
    const transcript = await transcribeForJob(workspace, source, audioPath, options);
    const analysis = { transcript, probe, observations: buildObservations(transcript, probe), sourceTiming };
    await saveAnalysis(workspace, job, analysis);
    await checkpoint(workspace, job, "analyzed");
    const provider = settings.dry_run && !process.env.OPENAI_API_KEY ? "heuristic" : undefined;
    const editorialPlan = await planEditorial(workspace, job, analysis, provider);
    return deliver(root, workspace, job, analysis, editorialPlan, options.resolve);
  });
}

export async function runReplan(root, options) {
  requireMediaRights();
  const previous = requestedJob(root, options, "replan");
  const previousJob = await readJob(previous);
  const source = await verifyJobSource(previous, previousJob.source);
  const workspace = jobWorkspace(root, previous.projectSlug);
  const job = newJob(workspace, source, { resolve_mode: "fcpxml", render_final: false, dry_run: false }, previous.jobId);
  return runJob(workspace, job, async () => {
    const previousTrack = previousJob.settings?.dialogue_track;
    if (previousTrack) job.settings.dialogue_track = previousTrack;
    const pinned = previousTrack && previousJob.edit_media
      ? await verifyJobEditMedia(previous, source, previousJob.edit_media).catch(() => null)
      : null;
    const { probe, sourceTiming, sourceProbe } = await prepareJobMedia(workspace, job, { pinned });
    await ensureDir(workspace.analysisPath);
    const savedAudio = join(previous.analysisPath, "audio.wav");
    const audioPath = join(workspace.analysisPath, "audio.wav");
    const needsProof = !previousTrack && sourceProbe.audio_streams.length > 1;
    const hasSavedAudio = await fileExists(savedAudio);
    const editPath = join(workspace.projectPath, job.edit_media.path);
    if (needsProof || !hasSavedAudio) await extractAnalysisAudio(editPath, audioPath, job.edit_media.audio_stream_index);
    else await copyFile(savedAudio, audioPath);

    let transcript;
    if (needsProof && (!hasSavedAudio || !(await analysisAudioMatches(savedAudio, audioPath)))) {
      console.log(`[${job.job_id}] saved transcription could not be matched to the selected dialogue track; transcribing the current WAV`);
      const originalPath = source.original_path || join(workspace.projectPath, source.path);
      transcript = await transcribeForJob(workspace, originalPath, audioPath, options);
    } else {
      ({ transcript } = await loadAnalysis(previous));
      const savedRaw = join(previous.analysisPath, "transcript.raw.json");
      if (await fileExists(savedRaw)) await copyFile(savedRaw, join(workspace.analysisPath, "transcript.raw.json"));
    }

    const analysis = { transcript, probe, observations: buildObservations(transcript, probe), sourceTiming };
    await saveAnalysis(workspace, job, analysis);
    await checkpoint(workspace, job, "analyzed");
    const editorialPlan = await planEditorial(workspace, job, analysis);
    return deliver(root, workspace, job, analysis, editorialPlan);
  });
}

export async function runResume(root, options) {
  const workspace = requestedJob(root, options, "resume");
  if (!(await fileExists(workspace.manifestPath))) throw new Error(`No saved job ${workspace.jobId} in project ${workspace.projectSlug}.`);
  return runJob(workspace, null, async (job) => {
    job.source = await verifyJobSource(workspace, job.source);
    if (job.edit_media) await verifyJobEditMedia(workspace, job.source, job.edit_media);
    job.settings ??= { resolve_mode: "fcpxml", render_final: false, dry_run: false };
    if (job.delivery) {
      if (job.state !== "delivered" && job.state !== "dry_run_complete") await finish(workspace, job);
      return job.delivery;
    }
    const editorialPath = join(workspace.planPath, "editorial-plan.json");
    if (!(await fileExists(editorialPath))) {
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
    const analysis = await loadAnalysis(workspace);
    if (job.edit_media) {
      if (job.settings.dialogue_track?.stream_index !== job.edit_media.source_audio_stream_index
        || analysis.probe.audio.stream_index !== job.edit_media.audio_stream_index) {
        throw new Error("Could not verify the saved dialogue track. Use replan to check its transcription against the selected track.");
      }
      if (analysis.sourceTiming?.source_sha256 !== job.source.sha256) {
        throw new Error("Could not verify the saved source picture timing. Use replan to rebuild the edit.");
      }
    } else {
      const { sourceTiming, sourceProbe } = await inspectSourceVideo(workspace, job.source);
      if (!job.settings.dialogue_track && sourceProbe.audio_streams.length > 1) {
        throw new Error("Could not verify this unfinished legacy edit's dialogue track. Use replan to check its saved transcription.");
      }
      if (sourceTiming.cadence !== "cfr" || sourceFrameCount(analysis.probe) !== sourceTiming.frame_count
        || analysis.probe.video.fps !== parseRational(sourceTiming.target_rate)) {
        throw new Error("Could not verify this unfinished legacy edit against the original picture. Use replan to rebuild the edit.");
      }
      analysis.sourceTiming = sourceTiming;
      analysis.probe.audio = sourceProbe.audio;
      analysis.probe.video.stream_index = sourceProbe.video.stream_index;
    }
    return deliver(root, workspace, job, analysis, await readJson(editorialPath), options.resolve);
  });
}

async function planEditorial(workspace, job, { transcript, observations, probe }, provider) {
  console.log(`[${workspace.jobId}] selecting the strongest coherent content`);
  const editorialPlan = await createEditorialPlan(transcript, observations, probe, provider);
  await writeJson(join(workspace.planPath, "editorial-plan.json"), editorialPlan);
  await checkpoint(workspace, job, "editorial_planned");
  return editorialPlan;
}

async function deliver(root, workspace, job, { transcript, observations, probe, sourceTiming }, editorialPlan, bridgeOverride) {
  const { outputPath, planPath, analysisPath, resolvePath } = workspace;
  const settings = job.settings;
  const mode = validateMode(settings.resolve_mode);
  const editMedia = job.edit_media || job.source;
  const identifiers = jobIdentifiers(workspace, editMedia);
  const hostRoot = root === "/video-data" ? process.env.HOST_PROJECT_ROOT : root;
  if (!hostRoot) throw new Error("HOST_PROJECT_ROOT is required to create a Resolve-importable FCPXML file.");
  const hostSourcePath = join(hostRoot, "projects", workspace.projectSlug, editMedia.path);
  const hostOutputPath = join(hostRoot, "projects", workspace.projectSlug, workspace.editPath);
  const checks = trackDeliveryChecks(join(workspace.jobPath, "validation", "qc-report.json"), job.job_id);

  const editPlanPath = join(planPath, "edit-plan.json");
  let editPlan;
  if (await fileExists(editPlanPath)) {
    editPlan = upgradeEditPlan(await readJson(editPlanPath));
    if (editPlan.plan_id !== job.job_id) throw new Error("Saved edit plan belongs to a different job.");
  } else {
    const compiled = buildEditPlan(transcript, observations, probe, identifiers, editorialPlan);
    editPlan = compiled.editPlan;
    await writeJson(join(planPath, "edit-decision-list.json"), compiled.decisionList);
  }
  const timing = await checks.check("edit_plan", () => verifyEditPlan(editPlan, probe, sourceTiming));
  await writeJson(editPlanPath, editPlan);
  await writeFile(join(analysisPath, "editorial-view.md"), formatEditorialView(editorialPlan.phrases || []), "utf8");
  const audioPath = join(analysisPath, "audio.wav");
  if (await fileExists(audioPath)) {
    const reviewPath = join(analysisPath, "audio-cut-reviews");
    await ensureDir(reviewPath);
    await writeAudioCutReviews(audioPath, [...(editorialPlan.remove_ranges || []), ...(editorialPlan.review_ranges || [])], transcript.words, reviewPath, writeJson);
  }

  await ensureDir(join(outputPath, "resolve"));
  await writeJson(join(outputPath, "chapters.json"), { schema_version: "1.0", chapters: editPlan.chapters });
  await writeFile(join(outputPath, "captions.srt"), buildSrt(transcript, editPlan, probe), "utf8");
  const timelinePath = join(outputPath, "resolve", "timeline.fcpxml");
  await writeFile(timelinePath, createFcpXml(editPlan, probe, { hostSourcePath, projectName: identifiers.projectName }), "utf8");
  await checkpoint(workspace, job, "planned");
  await checks.check("fcpxml_handoff", () => verifyFcpXml(timelinePath, editPlan, hostSourcePath, timing.frames));
  console.log(`[${job.job_id}] planned ${editPlan.segments.length} kept segments`);

  const delivery = {
    job_id: job.job_id,
    mode,
    status: settings.dry_run ? "dry_run" : "handoff_ready",
    fcpxml_path: join(hostOutputPath, "resolve", "timeline.fcpxml"),
    treatments: { fcpxml: { framing: "planned", chapter_markers: editPlan.chapters.length } },
  };
  const outputs = ["captions.srt", "chapters.json", "resolve/timeline.fcpxml"];
  if (!settings.dry_run && mode === "bridge") {
    const bridgeUrl = bridgeOverride || process.env.RESOLVE_BRIDGE_URL;
    if (!bridgeUrl) throw new Error("RESOLVE_BRIDGE_URL is required for bridge mode.");
    const request = createResolveRequest(editPlan, identifiers, settings.render_final);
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
    outputs.push(exportFile);
    delivery.treatments.bridge = result.treatments;
    if (settings.render_final) {
      await checkpoint(workspace, job, "rendered");
      await checks.check("resolve_render", () => verifyRender(join(outputPath, "final.mp4"), timing));
      await checkpoint(workspace, job, "render_verified");
      delivery.status = "resolve_render_verified";
      delivery.render_path = join(hostOutputPath, "final.mp4");
      outputs.push("final.mp4");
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
        projectAssetsPath: join(outputPath, "assets"),
        musicPath: settings.music_path,
      });
      await writeJson(join(resolvePath, "render-result.json"), render);
      delivery.treatments.preview = render.treatments;
      await checkpoint(workspace, job, "rendered");
      return verifyRender(renderPath, timing);
    });
    await checkpoint(workspace, job, "render_verified");
    delivery.status = "preview_verified";
    delivery.render_path = join(hostOutputPath, "final.mp4");
    outputs.push("final.mp4");
  }

  await checks.finish();
  const { job_id, status, treatments } = delivery;
  await writeJson(join(outputPath, "delivery.json"), { schema_version: "1.0", job_id, mode, status, outputs, treatments });
  job.delivery = delivery;
  await finish(workspace, job);
  return delivery;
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

function formatEditorialView(phrases) {
  return phrases.map((phrase) =>
    `${phrase.id} [${phrase.start_ms}-${phrase.end_ms}] ${phrase.text}\n  tokens: ${phrase.tokens.map((token) =>
      `${JSON.stringify(token.text)}@${token.start_ms}-${token.end_ms}ms(dur=${token.duration_ms},gap_before=${token.gap_before_ms ?? "?"},gap_after=${token.gap_after_ms ?? "?"},conf=${token.confidence ?? "?"})`,
    ).join(" ")}`,
  ).join("\n") + "\n";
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

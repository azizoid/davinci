import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ensureDir, fileExists, isoTimestamp, listFiles, loadDotEnv, sha256, slugify, writeJson } from "./lib/runtime.mjs";
import { extractAnalysisAudio, probeMedia } from "./lib/probe.mjs";
import { buildEditPlan, buildObservations, buildSrt } from "./lib/plan.mjs";
import { executeResolve } from "./lib/resolve-client.mjs";
import { normalizeTranscript, transcribeAudio } from "./lib/transcribe.mjs";
import { createFcpXml } from "./lib/fcpxml.mjs";
import { createEditorialPlan } from "./lib/editor.mjs";
import { discoverMusicTrack, renderFinalMedia } from "./lib/render.mjs";
import { writeAudioCutReviews } from "./lib/audio-review.mjs";

const PROJECT_ROOT = process.env.PROJECT_ROOT || resolve(fileURLToPath(new URL("..", import.meta.url)));
const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".m4v", ".mkv", ".avi"]);

async function main() {
  await loadDotEnv(join(PROJECT_ROOT, ".env"));
  const [command, ...args] = process.argv.slice(2);
  if (command === "edit") return runEdit(args);
  if (command === "replan") return runReplan(args);
  if (command === "resume") return runResume(args);
  if (command === "help" || !command) return printHelp();
  throw new Error(`Unknown command '${command}'.`);
}

function parseArgs(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--dry-run") options.dryRun = true;
    else if (argument === "--render-final") options.renderFinal = true;
    else if (argument === "--source") options.source = args[++index];
    else if (argument === "--project") options.project = args[++index];
    else if (argument === "--transcriber") options.transcriber = args[++index];
    else if (argument === "--mock-transcript") options.mockTranscript = args[++index];
    else if (argument === "--music") options.music = args[++index];
    else if (argument === "--keyterms") options.keyterms = args[++index];
    else if (argument === "--resolve") options.resolve = args[++index];
    else if (argument === "--resolve-mode") options.resolveMode = args[++index];
    else if (argument === "--job") options.job = args[++index];
    else throw new Error(`Unknown option '${argument}'.`);
  }
  return options;
}

async function runReplan(args) {
  const options = parseArgs(args);
  if (!options.project || !options.job) throw new Error("replan requires --project and --job.");
  if (process.env.WORKSPACE_RIGHTS_ATTESTED !== "true") throw new Error("Set WORKSPACE_RIGHTS_ATTESTED=true in .env after confirming you have permission to process this recording.");
  const projectSlug = slugify(options.project);
  const projectPath = join(PROJECT_ROOT, "projects", projectSlug);
  const previousJobPath = join(projectPath, ".work", options.job);
  const analysisPath = join(previousJobPath, "analysis");
  const transcript = await fileExists(join(analysisPath, "transcript.raw.json"))
    ? normalizeTranscript(JSON.parse(await readFile(join(analysisPath, "transcript.raw.json"), "utf8")))
    : JSON.parse(await readFile(join(analysisPath, "transcript.normalized.json"), "utf8"));
  const probe = JSON.parse(await readFile(join(analysisPath, "media-probe.json"), "utf8"));
  const projectManifest = JSON.parse(await readFile(join(projectPath, "project.json"), "utf8"));
  const sourceName = projectManifest.source.path.replace(/^raw\//u, "");
  const sourcePath = join(projectPath, "raw", sourceName);
  const sourceHash = await sha256(sourcePath);
  const jobId = `${projectSlug}-${isoTimestamp()}`;
  const jobPath = join(projectPath, ".work", jobId);
  const newAnalysisPath = join(jobPath, "analysis");
  const planPath = join(jobPath, "plan");
  const resolvePath = join(jobPath, "resolve");
  const reviewPath = join(newAnalysisPath, "audio-cut-reviews");
  const visibleResolvePath = join(projectPath, "resolve");
  await Promise.all([ensureDir(newAnalysisPath), ensureDir(planPath), ensureDir(resolvePath), ensureDir(visibleResolvePath), ensureDir(reviewPath)]);
  const manifest = {
    schema_version: "1.0", job_id: jobId, project_id: projectSlug, state: "analyzed",
    source: { original_path: sourcePath, sha256: sourceHash }, profile: "polished-talking-head-v2",
    states: [{ state: "analyzed", at: new Date().toISOString() }], replan_of: options.job,
  };
  const advance = async (state) => {
    manifest.state = state;
    manifest.states.push({ state, at: new Date().toISOString() });
    await writeJson(join(jobPath, "job.json"), manifest);
  };
  await writeJson(join(newAnalysisPath, "transcript.normalized.json"), transcript);
  if (await fileExists(join(analysisPath, "transcript.raw.json"))) {
    await copyFile(join(analysisPath, "transcript.raw.json"), join(newAnalysisPath, "transcript.raw.json"));
  }
  if (await fileExists(join(analysisPath, "audio.wav"))) {
    await copyFile(join(analysisPath, "audio.wav"), join(newAnalysisPath, "audio.wav"));
  }
  await writeJson(join(newAnalysisPath, "word-timeline.json"), buildWordTimeline(transcript));
  await writeJson(join(newAnalysisPath, "media-probe.json"), probe);
  const observations = buildObservations(transcript, probe);
  await writeJson(join(newAnalysisPath, "observations.json"), observations);
  console.log(`[${jobId}] replanning from cached transcript; no transcription or rendering`);
  const editorialPlan = await createEditorialPlan(transcript, observations, probe);
  await ensureDir(reviewPath);
  await writeAudioCutReviews(join(newAnalysisPath, "audio.wav"), [...editorialPlan.remove_ranges, ...editorialPlan.review_ranges], transcript.words, reviewPath, writeJson);
  await writeFile(join(newAnalysisPath, "editorial-view.md"), formatEditorialView(editorialPlan.phrases), "utf8");
  await writeJson(join(planPath, "editorial-plan.json"), editorialPlan);
  const projectName = `AI Edit - ${projectSlug} - ${jobId.slice(-14)}`;
  const identifiers = {
    jobId,
    projectPath: `/workspace/projects/${projectSlug}`,
    sourcePath: `/workspace/projects/${projectSlug}/raw/${sourceName}`,
    fcpxmlPath: `/workspace/projects/${projectSlug}/resolve/timeline.fcpxml`,
    projectName,
  };
  const plan = buildEditPlan(transcript, observations, probe, identifiers, editorialPlan);
  await writeJson(join(planPath, "edit-decision-list.json"), plan.decisionList);
  await writeJson(join(planPath, "edit-plan.json"), plan.editPlan);
  await writeJson(join(planPath, "resolve-operation-plan.json"), plan.operationPlan);
  await writeJson(join(projectPath, "chapters.json"), { schema_version: "1.0", chapters: plan.editPlan.chapters });
  await writeFile(join(projectPath, "captions.srt"), buildSrt(transcript, plan.editPlan, probe), "utf8");
  const hostProjectRoot = process.env.HOST_PROJECT_ROOT;
  if (!hostProjectRoot) throw new Error("HOST_PROJECT_ROOT is required to create a Resolve-importable FCPXML file.");
  const hostSourcePath = join(hostProjectRoot, "projects", projectSlug, "raw", sourceName);
  const hostFcpXmlPath = join(hostProjectRoot, "projects", projectSlug, "resolve", "timeline.fcpxml");
  await writeFile(join(visibleResolvePath, "timeline.fcpxml"), createFcpXml(plan.editPlan, probe, { hostSourcePath, projectName }), "utf8");
  projectManifest.latest_job_id = jobId;
  await writeJson(join(projectPath, "project.json"), projectManifest);
  await advance("planned");
  console.log(`[${jobId}] planned ${plan.editPlan.segments.length} kept segments and ${plan.decisionList.decisions.length - 1} removals`);
  console.log(`[${jobId}] Resolve timeline handoff: ${hostFcpXmlPath}`);
}

async function runResume(args) {
  const options = parseArgs(args);
  if (!options.project || !options.job) throw new Error("resume requires --project and --job.");
  const projectSlug = slugify(options.project);
  const projectPath = join(PROJECT_ROOT, "projects", projectSlug);
  const jobPath = join(projectPath, ".work", options.job);
  const analysisPath = join(jobPath, "analysis");
  const planPath = join(jobPath, "plan");
  const resolvePath = join(jobPath, "resolve");
  const visibleResolvePath = join(projectPath, "resolve");
  const transcript = await fileExists(join(analysisPath, "transcript.raw.json"))
    ? normalizeTranscript(JSON.parse(await readFile(join(analysisPath, "transcript.raw.json"), "utf8")))
    : JSON.parse(await readFile(join(analysisPath, "transcript.normalized.json"), "utf8"));
  const probe = JSON.parse(await readFile(join(analysisPath, "media-probe.json"), "utf8"));
  const editorialPlan = JSON.parse(await readFile(join(planPath, "editorial-plan.json"), "utf8"));
  const projectManifest = JSON.parse(await readFile(join(projectPath, "project.json"), "utf8"));
  const sourceName = projectManifest.source.path.replace(/^raw\//u, "");
  const jobManifestPath = join(jobPath, "job.json");
  const jobManifest = JSON.parse(await readFile(jobManifestPath, "utf8"));
  const projectName = `AI Edit - ${projectSlug} - ${options.job.slice(-14)}`;
  const identifiers = {
    jobId: options.job,
    projectPath: `/workspace/projects/${projectSlug}`,
    sourcePath: `/workspace/projects/${projectSlug}/raw/${sourceName}`,
    fcpxmlPath: `/workspace/projects/${projectSlug}/resolve/timeline.fcpxml`,
    projectName,
  };
  const plan = buildEditPlan(transcript, buildObservations(transcript, probe), probe, identifiers, editorialPlan);
  await Promise.all([ensureDir(planPath), ensureDir(resolvePath), ensureDir(visibleResolvePath)]);
  await writeJson(join(analysisPath, "transcript.normalized.json"), transcript);
  await writeJson(join(analysisPath, "word-timeline.json"), buildWordTimeline(transcript));
  await writeFile(join(analysisPath, "editorial-view.md"), formatEditorialView(editorialPlan.phrases), "utf8");
  const audioReviewPath = join(analysisPath, "audio-cut-reviews");
  if (await fileExists(join(analysisPath, "audio.wav"))) {
    await ensureDir(audioReviewPath);
    await writeAudioCutReviews(join(analysisPath, "audio.wav"), [...editorialPlan.remove_ranges, ...editorialPlan.review_ranges], transcript.words, audioReviewPath, writeJson);
  }
  await writeJson(join(planPath, "edit-decision-list.json"), plan.decisionList);
  await writeJson(join(planPath, "edit-plan.json"), plan.editPlan);
  await writeJson(join(planPath, "resolve-operation-plan.json"), plan.operationPlan);
  await writeJson(join(projectPath, "chapters.json"), { schema_version: "1.0", chapters: plan.editPlan.chapters });
  await writeFile(join(projectPath, "captions.srt"), buildSrt(transcript, plan.editPlan, probe), "utf8");
  const hostProjectRoot = process.env.HOST_PROJECT_ROOT;
  if (!hostProjectRoot) throw new Error("HOST_PROJECT_ROOT is required to create a Resolve-importable FCPXML file.");
  const hostSourcePath = join(hostProjectRoot, "projects", projectSlug, "raw", sourceName);
  const hostFcpXmlPath = join(hostProjectRoot, "projects", projectSlug, "resolve", "timeline.fcpxml");
  await writeFile(join(visibleResolvePath, "timeline.fcpxml"), createFcpXml(plan.editPlan, probe, { hostSourcePath, projectName }), "utf8");
  jobManifest.state = "planned";
  jobManifest.states ||= [];
  jobManifest.states.push({ state: "planned", at: new Date().toISOString(), resumed: true });
  await writeJson(jobManifestPath, jobManifest);
  projectManifest.latest_job_id = options.job;
  await writeJson(join(projectPath, "project.json"), projectManifest);
  console.log(`[${options.job}] resumed from cached editorial plan; ${editorialPlan.review_ranges?.length || 0} uncertain passage(s) retained for review`);
  console.log(`[${options.job}] Resolve timeline handoff: ${hostFcpXmlPath}`);
}

async function runEdit(args) {
  const options = parseArgs(args);
  if (process.env.WORKSPACE_RIGHTS_ATTESTED !== "true") {
    throw new Error("Set WORKSPACE_RIGHTS_ATTESTED=true in .env after confirming you have permission to process this recording.");
  }

  const inbox = join(PROJECT_ROOT, "work", "inbox");
  const source = options.source ? resolve(options.source) : await discoverSource(inbox);
  if (!(await fileExists(source))) throw new Error(`Source file does not exist: ${source}`);

  const sourceHash = await sha256(source);
  const projectSlug = slugify(options.project || basename(source, extname(source)));
  const projectPath = join(PROJECT_ROOT, "projects", projectSlug);
  const jobId = `${projectSlug}-${isoTimestamp()}`;
  const jobPath = join(projectPath, ".work", jobId);
  const analysisPath = join(jobPath, "analysis");
  const planPath = join(jobPath, "plan");
  const resolvePath = join(jobPath, "resolve");
  const visibleResolvePath = join(projectPath, "resolve");
  const resolveMode = options.resolveMode || process.env.RESOLVE_MODE || "fcpxml";
  await Promise.all([
    ensureDir(join(projectPath, "raw")),
    ensureDir(join(projectPath, "assets")),
    ensureDir(join(projectPath, "thumbnails")),
    ensureDir(join(projectPath, "shorts")),
    ensureDir(join(projectPath, "social")),
    ensureDir(visibleResolvePath),
    ensureDir(analysisPath),
    ensureDir(planPath),
    ensureDir(resolvePath),
  ]);

  const sourceName = await copySource(source, projectPath, sourceHash);
  const projectSource = join(projectPath, "raw", sourceName);
  const projectName = `AI Edit - ${projectSlug} - ${jobId.slice(-14)}`;
  const jobManifest = {
    schema_version: "1.0",
    job_id: jobId,
    project_id: projectSlug,
    state: "discovered",
    source: { original_path: source, sha256: sourceHash },
    profile: "polished-talking-head-v2",
    states: [{ state: "discovered", at: new Date().toISOString() }],
  };
  const advance = async (state) => {
    jobManifest.state = state;
    jobManifest.states.push({ state, at: new Date().toISOString() });
    await writeJson(join(jobPath, "job.json"), jobManifest);
  };
  await advance("ingested");
  await writeJson(join(projectPath, "project.json"), {
    schema_version: "1.0",
    project_id: projectSlug,
    latest_job_id: jobId,
    source: { path: `raw/${sourceName}`, sha256: sourceHash },
    profile: "polished-talking-head-v2",
    rights_attestation: "workspace-attested",
  });

  console.log(`[${jobId}] probing source`);
  const probe = await probeMedia(projectSource);
  await writeJson(join(analysisPath, "media-probe.json"), probe);

  const analysisAudio = join(analysisPath, "audio.wav");
  console.log(`[${jobId}] extracting analysis audio`);
  await extractAnalysisAudio(projectSource, analysisAudio);

  console.log(`[${jobId}] transcribing with ${options.transcriber || process.env.TRANSCRIBER || "elevenlabs"}`);
  const keyterms = await loadTranscriptionKeyterms(source, options.keyterms);
  const rawTranscript = await transcribeAudio(analysisAudio, {
    provider: options.transcriber,
    mockPath: options.mockTranscript,
    keyterms,
  });
  await writeJson(join(analysisPath, "transcript.raw.json"), rawTranscript);
  const transcript = normalizeTranscript(rawTranscript);
  await writeJson(join(analysisPath, "transcript.normalized.json"), transcript);
  await writeJson(join(analysisPath, "word-timeline.json"), buildWordTimeline(transcript));

  const observations = buildObservations(transcript, probe);
  await writeJson(join(analysisPath, "observations.json"), observations);
  await advance("analyzed");
  console.log(`[${jobId}] selecting the strongest coherent content`);
  const editorialProvider = options.dryRun && !process.env.OPENAI_API_KEY ? "heuristic" : undefined;
  const editorialPlan = await createEditorialPlan(transcript, observations, probe, editorialProvider);
  const audioReviewPath = join(analysisPath, "audio-cut-reviews");
  await ensureDir(audioReviewPath);
  await writeAudioCutReviews(analysisAudio, [...editorialPlan.remove_ranges, ...editorialPlan.review_ranges], transcript.words, audioReviewPath, writeJson);
  await writeFile(join(analysisPath, "editorial-view.md"), formatEditorialView(editorialPlan.phrases), "utf8");
  await writeJson(join(planPath, "editorial-plan.json"), editorialPlan);
  const identifiers = {
    jobId,
    projectPath: `/workspace/projects/${projectSlug}`,
    sourcePath: `/workspace/projects/${projectSlug}/raw/${sourceName}`,
    fcpxmlPath: `/workspace/projects/${projectSlug}/resolve/timeline.fcpxml`,
    projectName,
  };
  const plan = buildEditPlan(transcript, observations, probe, identifiers, editorialPlan);
  plan.operationPlan.target.render_final = options.renderFinal;
  await writeJson(join(planPath, "edit-decision-list.json"), plan.decisionList);
  await writeJson(join(planPath, "edit-plan.json"), plan.editPlan);
  await writeJson(join(planPath, "resolve-operation-plan.json"), plan.operationPlan);
  await writeJson(join(projectPath, "chapters.json"), {
    schema_version: "1.0",
    chapters: plan.editPlan.chapters,
  });
  await writeFile(join(projectPath, "captions.srt"), buildSrt(transcript, plan.editPlan, probe), "utf8");
  const hostProjectRoot = process.env.HOST_PROJECT_ROOT;
  if (!hostProjectRoot) {
    throw new Error("HOST_PROJECT_ROOT is required to create a Resolve-importable FCPXML file.");
  }
  const hostSourcePath = join(hostProjectRoot, "projects", projectSlug, "raw", sourceName);
  const hostFcpXmlPath = join(hostProjectRoot, "projects", projectSlug, "resolve", "timeline.fcpxml");
  await writeFile(
    join(visibleResolvePath, "timeline.fcpxml"),
    createFcpXml(plan.editPlan, probe, { hostSourcePath, projectName }),
    "utf8",
  );
  await advance("planned");

  console.log(`[${jobId}] planned ${plan.editPlan.segments.length} kept segments and ${plan.decisionList.decisions.length - 1} removals`);
  if (options.dryRun) {
    console.log(`[${jobId}] Resolve timeline handoff: ${hostFcpXmlPath}`);
    console.log(`[${jobId}] dry run complete: ${jobPath}`);
    return;
  }
  if (resolveMode !== "fcpxml" && resolveMode !== "bridge") {
    throw new Error(`Unsupported resolve mode '${resolveMode}'. Use 'fcpxml' or 'bridge'.`);
  }
  if (resolveMode === "fcpxml") {
    if (options.renderFinal) {
      const musicPath = await discoverMusicTrack(PROJECT_ROOT, options.music);
      console.log(`[${jobId}] rendering an MP4 preview with dialogue cleanup and chapter cards${musicPath ? " and ducked music" : ""}`);
      const renderResult = await renderFinalMedia({
        sourcePath: projectSource,
        outputPath: join(projectPath, "final.mp4"),
        plan: plan.editPlan,
        probe,
        projectAssetsPath: join(projectPath, "assets"),
        musicPath,
      });
      await writeJson(join(resolvePath, "render-result.json"), renderResult);
      await advance("rendered");
      console.log(`[${jobId}] preview render: ${join(projectPath, "final.mp4")}`);
    }
    console.log(`[${jobId}] Resolve timeline handoff: ${hostFcpXmlPath}`);
    console.log(`[${jobId}] import the FCPXML to continue editing the cut timeline in Resolve.`);
    return;
  }
  const bridgeUrl = options.resolve || process.env.RESOLVE_BRIDGE_URL;
  if (!bridgeUrl) throw new Error("RESOLVE_BRIDGE_URL is required unless --dry-run is used.");
  console.log(`[${jobId}] sending operation plan to Resolve bridge`);
  const result = await executeResolve(plan.operationPlan, bridgeUrl);
  await advance("timeline_built");
  await writeJson(join(resolvePath, "timeline-snapshot.json"), result.timeline_snapshot || result);
  await writeJson(join(resolvePath, "execution-result.json"), result);
  await advance("validated");
  if (result.render_path) await advance("rendered");
  await advance("delivered");
  console.log(`[${jobId}] Resolve timeline: ${result.timeline_name}`);
  if (result.voice_isolation?.applied) {
    console.log(`[${jobId}] native Voice Isolation enabled on audio track ${result.voice_isolation.track_index} at ${result.voice_isolation.amount}%`);
  } else if (result.voice_isolation?.message) {
    console.warn(`[${jobId}] Voice Isolation was not applied: ${result.voice_isolation.message}`);
  }
  console.log(`[${jobId}] Resolve project export: ${result.project_export_path}`);
  if (result.render_path) console.log(`[${jobId}] rendered: ${result.render_path}`);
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

async function discoverSource(inbox) {
  const files = await listFiles(inbox, VIDEO_EXTENSIONS);
  if (files.length === 0) throw new Error(`No supported video found in ${inbox}.`);
  if (files.length > 1) throw new Error(`More than one video is in ${inbox}; pass --source explicitly.`);
  return files[0];
}

async function copySource(source, projectPath, sourceHash) {
  const destinationDirectory = join(projectPath, "raw");
  const originalName = basename(source);
  const originalDestination = join(destinationDirectory, originalName);
  if (await fileExists(originalDestination)) {
    if ((await sha256(originalDestination)) === sourceHash) return originalName;
    const extension = extname(originalName);
    const stem = basename(originalName, extension);
    const alternateName = `${stem}-${sourceHash.slice(0, 8)}${extension}`;
    await copyFile(source, join(destinationDirectory, alternateName));
    return alternateName;
  }
  await copyFile(source, originalDestination);
  return originalName;
}

function printHelp() {
  console.log(`Usage:\n  node src/cli.mjs edit [--source /workspace/work/inbox/video.mov] [--keyterms "Codex,Claude"] [--music /workspace/work/music/track.mp3] [--render-final] [--dry-run]\n  node src/cli.mjs replan --project work-life-balance --job work-life-balance-20260926110539\n  node src/cli.mjs resume --project work-life-balance --job work-life-balance-20260926110539\n\nThe default profile prepares an editable FCPXML cut timeline for DaVinci Resolve. --render-final optionally creates a separate MP4 preview. replan reuses cached transcription and never renders. resume builds a timeline from a saved editorial plan; uncertain passages stay in the cut for review.`);
}

main().catch((error) => {
  console.error(`\nERROR: ${error.message}`);
  process.exitCode = 1;
});

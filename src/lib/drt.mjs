import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { alignedAudioFilter } from "./audio-alignment.mjs";
import { analyzeGrade } from "./grade.mjs";
import { displayDimensions, probeDecodedAudioBounds, probeMedia } from "./probe.mjs";
import { voiceFilter } from "./render.mjs";
import { createResolveRequest, executeResolve } from "./resolve-client.mjs";
import { ensureDir, fileExists, run, sha256, writeJson, writeText } from "./runtime.mjs";

export const DRT = "resolve/timeline.drt";
const verifier = fileURLToPath(new URL("../../host/drt_verify.py", import.meta.url));

export async function cleanDialogue(source, path, probe, alignment) {
  const dialogue = alignedAudioFilter(alignment, 48000);
  const temp = path + ".tmp.mov";
  try {
    await run("ffmpeg", [
      "-nostdin", "-v", "error", "-y", "-copyts", "-start_at_zero",
      "-itsoffset", (probe.format.start_time_s - probe.video.start_time_s).toFixed(9), "-i", source,
      "-map", `0:${probe.video.stream_index}`, "-map", `0:${alignment.audio_stream_index}`,
      "-c:v", "copy", "-c:a", "pcm_s24le", "-af",
      voiceFilter(dialogue) + ",alimiter=limit=0.95:level=0:latency=1",
      "-video_track_timescale", probe.video.time_base.split("/")[1],
      "-movie_timescale", "120000", "-use_editlist", "1", "-avoid_negative_ts", "disabled", temp,
    ]);
    const result = await probeMedia(temp);
    const audio = await probeDecodedAudioBounds(temp, result.audio);
    const rate = result.audio.sample_rate;
    if (result.video.codec !== probe.video.codec || result.video.frames !== probe.video.frames
      || Math.abs(result.video.fps - probe.video.fps) > 0.005 || rate !== 48000
      || result.audio.channels !== probe.audio.channels || result.audio.codec !== "pcm_s24le"
      || Math.abs(audio.first - result.video.start_time_s) * rate > 1.01
      || Math.abs(audio.duration * rate - dialogue.sample_count) > 1.01) {
      throw new Error("Clean dialogue media failed video or audio synchronization checks.");
    }
    await rename(temp, path);
    return { sha256: await sha256(path), sample_rate: rate, samples: dialogue.sample_count,
      channels: result.audio.channels, processing: ["highpass", "lowpass", "afftdn", "acompressor", "alimiter"] };
  } finally {
    await rm(temp, { force: true });
  }
}

function lua(value) {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string") return '"' + value.replace(/[\x00-\x1f"\\]/gu,
    (ch) => "\\" + String(ch.charCodeAt(0)).padStart(3, "0")) + '"';
  if (Array.isArray(value)) return "{" + value.map(lua).join(",") + "}";
  if (!value || typeof value !== "object") throw new Error("Invalid Resolve script parameter.");
  return "{" + Object.entries(value).map(([k, v]) => `[${lua(k)}]=${lua(v)}`).join(",") + "}";
}

export function finishJob(plan, grade, probe) {
  return {
    name: `AI Edit - ${plan.plan_id.slice(0, 40)}`, grade, fps: probe.video.fps, ...displayDimensions(probe.video),
    parts: plan.segments.map((s) => [s.source_start_frame, s.source_end_frame, s.timeline_start_frame, s.framing.scale]),
    chapters: (plan.chapters || []).map((ch) => [ch.timeline_start_frame, ch.title]),
  };
}

export async function finishScript(job, source, output) {
  const body = await readFile(new URL("../../host/finish.lua", import.meta.url), "utf8");
  return body + `\nfinish(${lua({ ...job, source, output })})\n`;
}

async function waitForResolve(root, workspace, hostOutputPath, job) {
  const wait = Number(process.env.RESOLVE_WAIT_SECONDS ?? 180);
  if (!Number.isFinite(wait) || wait < 0) throw new Error("RESOLVE_WAIT_SECONDS must be nonnegative.");
  const queue = join(root, ".work", "resolve-pending");
  const request = join(queue, "request.lua");
  const archive = join(workspace.outputPath, DRT);
  await mkdir(join(root, ".work"), { recursive: true, mode: 0o700 });
  await mkdir(queue, { mode: 0o700 }).catch((error) => {
    if (error.code === "EEXIST") throw new Error("Another Resolve export is pending. Run resume once it finishes.");
    throw error;
  });
  try {
    const data = { ...job, attempt: randomUUID(), id: workspace.jobId, slug: workspace.projectSlug };
    await writeText(request, `return ${lua(data)}\n`);
    console.log("Waiting for Resolve. In the destination project, select Workspace > Scripts > Start AI Edit once.");
    console.log(`For a one-off export instead, run in Workspace > Console:\ndofile(${lua(join(hostOutputPath, "resolve/finish.lua"))})`);
    const deadline = Date.now() + wait * 1000;
    while (!(await fileExists(archive)) && Date.now() < deadline) await delay(1000);
    if (!(await fileExists(archive))) {
      throw new Error(`Waiting for Resolve export. Start the script and run resume --project ${workspace.projectSlug} --job ${workspace.jobId}. No hosted calls will be repeated.`);
    }
    await delay(500);
  } finally {
    await rm(request, { force: true });
    await rmdir(queue);
  }
}

const LEVELER = "AI Edit - Dialogue Leveler";

export function resolveVoice() {
  const voice = process.env.RESOLVE_VOICE || "ffmpeg";
  if (!["fairlight", "ffmpeg"].includes(voice)) throw new Error("RESOLVE_VOICE must be fairlight or ffmpeg.");
  return voice;
}

export async function verifyNative(workspace, hostSource, planPath, leveler) {
  const { stdout } = await run("python3", [verifier, join(workspace.outputPath, DRT), planPath,
    hostSource, "--require-color", ...(leveler ? ["--require-leveler"] : [])]);
  return JSON.parse(stdout);
}

export function dialogueFile(workspace) {
  return `resolve/dialogue-${workspace.jobId.slice(-12)}.mov`;
}

export async function finishResolve({ workspace, plan, planPath, probe, alignment, identifiers, hostOutputPath,
  source, hostSourcePath, editMedia, voiceMode, root, bridgeUrl }) {
  const { outputPath, resolvePath } = workspace;
  const leveler = voiceMode === "fairlight";
  const mediaFile = leveler ? null : dialogueFile(workspace);
  const path = leveler ? source : join(outputPath, mediaFile);
  const hostSource = leveler ? hostSourcePath : join(hostOutputPath, mediaFile);
  const archive = join(outputPath, DRT);
  await ensureDir(resolvePath);
  const recipe = join(resolvePath, "finish.json");
  const planHash = await sha256(planPath);
  let settings;
  if (await fileExists(recipe)) {
    settings = JSON.parse(await readFile(recipe, "utf8"));
    if (settings.plan_sha256 !== planHash || settings.media_file !== mediaFile || settings.voice.sha256 !== await sha256(path)) {
      throw new Error("The finish plan or cleaned media changed. Create a new revision with replan.");
    }
  } else {
    if (await fileExists(archive)) throw new Error("An untracked DRT already exists in this job.");
    const color = await analyzeGrade(source, plan, probe);
    const voice = leveler
      ? { preset: LEVELER, track: 1, sha256: editMedia.sha256 }
      : await cleanDialogue(source, path, probe, alignment);
    settings = { plan_sha256: planHash, voice, color, media_file: mediaFile };
    await writeJson(recipe, settings);
  }
  const { slope, offset, power, saturation } = settings.color.cdl;
  const grade = { NodeIndex: 1, Slope: slope.join(" "), Offset: offset.join(" "), Power: power.join(" "), Saturation: saturation };
  if (!(await fileExists(archive))) {
    const job = finishJob(plan, grade, probe);
    if (leveler) {
      job.preset = LEVELER;
      job.media = editMedia.path;
    }
    const script = await finishScript(job, hostSource, join(hostOutputPath, DRT));
    await writeText(join(outputPath, "resolve/finish.lua"), script);
    if (bridgeUrl && await fileExists(join(root, ".work", "resolve-bridge.token"))) {
      const request = createResolveRequest(plan, identifiers, false, probe);
      request.schema_version = "1.2";
      if (leveler) request.fairlight_preset = LEVELER;
      else request.target.source_path = join(identifiers.projectPath, mediaFile);
      request.target.timeline_export_path = join(identifiers.projectPath, DRT);
      request.target.size = displayDimensions(probe.video);
      request.grade = grade;
      request.chapters = plan.chapters;
      await writeJson(join(workspace.planPath, "resolve-request.json"), request);
      const result = await executeResolve(request, bridgeUrl, root);
      await writeJson(join(resolvePath, "execution-result.json"), result);
      if (result.source_path !== hostSource) throw new Error("Resolve bridge used unexpected media.");
      const rate = parseFloat(result.timeline_snapshot?.frame_rate);
      if (!Number.isFinite(rate) || Math.abs(rate - probe.video.fps) > 0.005) throw new Error("Resolve changed the frame rate.");
      // Native archive verification below is authoritative for both tracks, including fractional In values.
    } else {
      await waitForResolve(root, workspace, hostOutputPath, job);
    }
  }
  const verification = await verifyNative(workspace, hostSource, planPath, leveler);
  return { ...settings, verification };
}

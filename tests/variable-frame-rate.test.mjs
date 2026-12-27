import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { verifyEditPlan, verifyRender } from "../src/lib/delivery-checks.mjs";
import { runEdit, runReplan, runResume } from "../src/lib/pipeline.mjs";
import { buildEditPlan } from "../src/lib/plan.mjs";
import { probeMedia, probeVideoTiming } from "../src/lib/probe.mjs";
import { parseRational, run, sha256 } from "../src/lib/runtime.mjs";
import { jobWorkspace, storeSource } from "../src/lib/workspace.mjs";

const toolsAvailable = ["ffmpeg", "ffprobe"].every((tool) => spawnSync(tool, ["-version"]).status === 0);
const needsMediaTools = { skip: toolsAvailable ? false : "FFmpeg and FFprobe are required" };
const frameSeconds = 1 / 30;
const json = async (path) => JSON.parse(await readFile(path, "utf8"));

async function fixture(t, { vfr = true, extension = "mp4", videoSeconds = 4, audioSeconds = 4, videoStart = 0, audioStart = 0,
  rate = vfr ? "30" : "30000/1001", select = "lt(n,30)+mod(n,2)", videoOptions = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), "davinchi-vfr-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const source = join(root, `recording.${extension}`);
  const filters = ["drawbox=color=red:t=fill:enable='gte(t,3.75)'"];
  if (vfr) filters.push(`select='${select}'`);
  await run("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-itsoffset", String(videoStart),
    "-i", `color=blue:s=96x64:r=${rate}:d=${videoSeconds}`,
    "-f", "lavfi", "-itsoffset", String(audioStart),
    "-i", `sine=frequency=440:sample_rate=48000:duration=${audioSeconds}`,
    "-vf", filters.join(","), "-fps_mode", "passthrough",
    "-c:v", "libx264", "-threads", "1", ...videoOptions,
    "-c:a", extension === "mp4" ? "aac" : "pcm_s16le", source,
  ]);
  return { root, source };
}

async function redMarker(path) {
  const { stdout } = await run("ffprobe", [
    "-v", "error", "-select_streams", "v:0", "-show_frames", "-show_entries",
    "frame=best_effort_timestamp_time,duration_time,pkt_duration_time", "-of", "json", path,
  ]);
  const { frames } = JSON.parse(stdout);
  const times = frames.map((frame) => Number(frame.best_effort_timestamp_time));
  const { stdout: pixels } = await run("ffmpeg", [
    "-v", "error", "-i", path, "-an", "-vf", "scale=1:1,format=rgb24", "-fps_mode", "passthrough", "-f", "rawvideo", "-",
  ], { encoding: "buffer" });
  assert.equal(pixels.length / 3, times.length);
  const isRed = (index) => pixels[3 * index] > pixels[3 * index + 2];
  const last = frames.at(-1);
  const duration = times.at(-1) + Number(last.duration_time ?? last.pkt_duration_time) - times[0];
  return { first: times.find((_, index) => isRed(index)), lastIsRed: isRed(times.length - 1), duration };
}

test("prepares VFR without shortening the presented picture", needsMediaTools, async (t) => {
  const { root, source } = await fixture(t);
  const workspace = jobWorkspace(root, "fixture", "edition");
  const sourceRef = await storeSource(workspace, source);
  const original = await probeMedia(source);
  const originalMarker = await redMarker(source);
  assert.equal(original.video.frames, 75);
  assert.equal(originalMarker.lastIsRed, true);
  assert.ok(originalMarker.first >= 3.75);

  const { prepareEditMedia } = await import("../src/lib/edit-media.mjs");
  const timing = await probeVideoTiming(source, original.video.stream_index);
  assert.equal(timing.cadence, "vfr");
  assert.equal(timing.target_rate, "30/1");
  const originalPictureSeconds = originalMarker.duration;
  assert.ok(Math.abs(originalPictureSeconds - 4) <= 0.000002);
  assert.ok(Math.abs(timing.duration_s - originalPictureSeconds) <= 1 / 15360);

  const interrupted = join(workspace.projectPath, "media", workspace.jobId, ".edit.interrupted.mov");
  await mkdir(dirname(interrupted), { recursive: true });
  await writeFile(interrupted, "partial transcode");
  const prepared = await prepareEditMedia(workspace, sourceRef, original, { timing });
  assert.ok(Math.abs(prepared.probe.video.duration_s - originalPictureSeconds) <= frameSeconds);
  assert.equal(prepared.probe.video.frames, 120);
  assert.equal(prepared.path, "media/edition/edit.mov");
  const editPath = join(workspace.projectPath, prepared.path);
  assert.equal(await sha256(editPath), prepared.sha256);
  assert.equal(await sha256(source), prepared.source_sha256);
  assert.equal(await sha256(join(workspace.projectPath, sourceRef.path)), sourceRef.sha256);
  const preparedMarker = await redMarker(editPath);
  assert.equal(preparedMarker.lastIsRed, true);
  assert.ok(Math.abs(preparedMarker.first - originalMarker.first) <= frameSeconds);
  const reused = await prepareEditMedia(workspace, sourceRef, original, { timing });
  assert.equal(reused.sha256, prepared.sha256);
  await writeFile(editPath, "damaged prepared media");
  await assert.rejects(prepareEditMedia(workspace, sourceRef, original, { timing, pinned: prepared }), /verif|checksum/u);
  await assert.rejects(prepareEditMedia(workspace, sourceRef, original, { timing }), /verif|checksum/u);
});

test("uses a rounded 30000/1001 CFR original with no reported frame count", needsMediaTools, async (t) => {
  const { root, source } = await fixture(t, { vfr: false, extension: "mkv" });
  const workspace = jobWorkspace(root, "fixture", "edition");
  const sourceRef = await storeSource(workspace, source);
  const probe = await probeMedia(source);
  assert.equal(probe.video.frames, null);
  const { prepareEditMedia } = await import("../src/lib/edit-media.mjs");
  const timing = await probeVideoTiming(source, probe.video.stream_index);
  assert.equal(timing.cadence, "cfr");
  assert.equal(timing.target_rate, "30000/1001");
  const prepared = await prepareEditMedia(workspace, sourceRef, probe, { timing });
  assert.equal(prepared.kind, "original");
  assert.equal(prepared.path, sourceRef.path);
  assert.equal(prepared.probe.video.fps_expression, "30000/1001");
  assert.equal(prepared.probe.video.frames, 120);
});

test("measures a VFR picture separately from its longer, earlier audio", needsMediaTools, async (t) => {
  const { root, source } = await fixture(t, { extension: "mkv", videoStart: 7 / 30, audioSeconds: 5 });
  const workspace = jobWorkspace(root, "fixture", "edition");
  const sourceRef = await storeSource(workspace, source);
  const probe = await probeMedia(source);
  assert.equal(probe.video.frames, null);
  const { prepareEditMedia } = await import("../src/lib/edit-media.mjs");
  const timing = await probeVideoTiming(source, probe.video.stream_index);
  assert.equal(timing.cadence, "vfr");
  assert.ok(Math.abs(timing.first_presentation_s - 0.233) < 0.001);
  assert.ok(Math.abs(timing.duration_s - 4) <= 0.001);
  const prepared = await prepareEditMedia(workspace, sourceRef, probe, { timing });
  assert.ok(Math.abs(prepared.probe.video.start_time_s - prepared.probe.audio.start_time_s - 0.233) <= 0.001);
  assert.ok(Math.abs(prepared.probe.video.duration_s - 4) <= frameSeconds);
});

test("keeps the final picture with reordered H.264 and two late audio tracks", needsMediaTools, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "davinchi-vfr-tracks-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const source = join(root, "late-audio.mp4");
  await run("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "color=blue:s=96x64:r=30:d=4",
    "-f", "lavfi", "-itsoffset", "0.217", "-i", "anullsrc=r=48000:cl=stereo:d=4",
    "-f", "lavfi", "-itsoffset", "1.101", "-i", "anullsrc=r=44100:cl=5.1:d=4",
    "-map", "0:v", "-map", "1:a", "-map", "2:a",
    "-vf", "drawbox=color=red:t=fill:enable='gte(t,3.966)',select='lt(n,30)+mod(n,2)'", "-fps_mode", "passthrough",
    "-c:v", "libx264", "-threads", "1", "-enc_time_base:v", "1/30000",
    "-colorspace", "bt2020nc", "-color_trc", "smpte2084", "-color_primaries", "bt2020",
    "-c:a", "aac", source,
  ]);
  const workspace = jobWorkspace(root, "fixture", "edition");
  const sourceRef = await storeSource(workspace, source);
  const probe = await probeMedia(source);
  const timing = await probeVideoTiming(source, probe.video.stream_index);
  assert.equal(timing.last_pts, 119000);
  assert.equal(timing.end_pts, 120000);
  assert.equal(timing.end_evidence, "frame-period-estimate");
  assert.equal((await redMarker(source)).lastIsRed, true);
  const { prepareEditMedia } = await import("../src/lib/edit-media.mjs");
  const prepared = await prepareEditMedia(workspace, sourceRef, probe, { timing });
  assert.equal(prepared.probe.video.frames, 120);
  assert.equal((await redMarker(join(workspace.projectPath, prepared.path))).lastIsRed, true);
  assert.equal(prepared.probe.video.color_primaries, "bt2020");
  assert.equal(prepared.probe.video.color_transfer, "smpte2084");
  assert.equal(prepared.probe.video.color_space, "bt2020nc");
  assert.deepEqual(prepared.probe.audio_streams.map((track) => [track.channel_layout, track.sample_rate]), [
    ["stereo", 48000], ["5.1", 44100],
  ]);
  for (const [ordinal, track] of probe.audio_streams.entries()) {
    assert.ok(track.start_time_s > 0);
    assert.ok(Math.abs(track.start_time_s - prepared.probe.audio_streams[ordinal].start_time_s) < 0.001);
  }
});

test("uses a zero-origin stream end and rejects a clock with no picture end evidence", async (t) => {
  const clockFixture = await mkdtemp(join(tmpdir(), "davinchi-probe-clock-"));
  t.after(() => rm(clockFixture, { force: true, recursive: true }));
  await writeFile(join(clockFixture, "ffprobe"), `#!/bin/sh
case "$*" in
  *-show_frames*) printf '%s\\n' 'frame|best_effort_timestamp=0' 'side_data|unrelated=caption' 'frame|best_effort_timestamp=1000' ;;
  *-show_packets*) printf '%s\\n' 'packet|pts=0' 'packet|pts=1000' ;;
  *stream-end) printf '%s\\n' '{"streams":[{"index":0,"time_base":"1/30000","start_pts":0,"duration_ts":2000,"r_frame_rate":"30/1"}]}' ;;
  *) printf '%s\\n' '{"streams":[{"index":0,"time_base":"1/30000","start_pts":0,"r_frame_rate":"30/1"}]}' ;;
esac
`, { mode: 0o755 });
  const previousPath = process.env.PATH;
  process.env.PATH = `${clockFixture}:${previousPath}`;
  t.after(() => { process.env.PATH = previousPath; });
  const timing = await probeVideoTiming("stream-end", 0);
  assert.equal(timing.end_pts, 2000);
  assert.equal(timing.end_evidence, "video-stream-end");
  await assert.rejects(probeVideoTiming("unknown-end", 0), /Unresolvable video timebase/u);
});

test("keeps the first decoded Opus sample when preparing PCM", needsMediaTools, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "davinchi-vfr-opus-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const source = join(root, "late-opus.mkv");
  await run("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "color=blue:s=96x64:r=30:d=4",
    "-f", "lavfi", "-itsoffset", "0.217", "-i", "sine=frequency=1100:sample_rate=48000:duration=4",
    "-vf", "select='lt(n,30)+mod(n,2)'", "-fps_mode", "passthrough",
    "-c:v", "libx264", "-threads", "1", "-c:a", "libopus", source,
  ]);
  const { stdout } = await run("ffprobe", [
    "-v", "error", "-select_streams", "a:0", "-read_intervals", "%+#32",
    "-show_frames", "-show_entries", "frame=best_effort_timestamp_time", "-of", "json", source,
  ]);
  const firstDecodedSample = Number(JSON.parse(stdout).frames[0].best_effort_timestamp_time);
  const workspace = jobWorkspace(root, "fixture", "edition");
  const sourceRef = await storeSource(workspace, source);
  const probe = await probeMedia(source);
  assert.ok(Math.abs(firstDecodedSample - probe.audio.start_time_s) > 0.002);
  const { prepareEditMedia } = await import("../src/lib/edit-media.mjs");
  const prepared = await prepareEditMedia(workspace, sourceRef, probe);
  assert.match(prepared.probe.audio.codec, /^pcm/u);
  assert.ok(Math.abs(prepared.probe.audio.start_time_s - firstDecodedSample) <= 0.001);
});

test("checks AAC padding at the audio clock when the picture is 120 fps", needsMediaTools, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "davinchi-vfr-120-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const source = join(root, "late-aac.mp4");
  await run("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "color=blue:s=96x64:r=120:d=4",
    "-f", "lavfi", "-itsoffset", "0.217", "-i", "sine=frequency=1100:sample_rate=48000:duration=4",
    "-vf", "select='lt(n,120)+mod(n,2)'", "-fps_mode", "passthrough",
    "-c:v", "libx264", "-bf", "0", "-threads", "1", "-c:a", "aac", source,
  ]);
  const workspace = jobWorkspace(root, "fixture", "edition");
  const sourceRef = await storeSource(workspace, source);
  const probe = await probeMedia(source);
  const { prepareEditMedia } = await import("../src/lib/edit-media.mjs");
  const prepared = await prepareEditMedia(workspace, sourceRef, probe);
  assert.equal(prepared.probe.video.fps_expression, "120/1");
  assert.ok(Math.abs(prepared.probe.audio.start_time_s - probe.audio.start_time_s) <= 0.001);
});

async function editFixture(t, fixtureOptions) {
  const { root, source } = await fixture(t, fixtureOptions);
  const transcript = join(root, "transcript.json");
  await writeFile(transcript, JSON.stringify({
    words: [
      { type: "word", text: "Beginning.", start: 0.2, end: 0.7 },
      { type: "word", text: "Middle.", start: 1.8, end: 2.4 },
      { type: "word", text: "Ending.", start: 3.5, end: 3.8 },
    ],
  }));
  const previousEnvironment = {};
  for (const [key, value] of Object.entries({ WORKSPACE_RIGHTS_ATTESTED: "true", EDITOR_PROVIDER: "heuristic" })) {
    previousEnvironment[key] = process.env[key];
    process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return { root, source, options: { source, project: "fixture", transcriber: "mock", mockTranscript: transcript, resolveMode: "fcpxml", target: "both", renderFinal: true } };
}

test("keeps the final word at a millisecond-rounded MKV picture end", needsMediaTools, async (t) => {
  const { root, source, options } = await editFixture(t, {
    vfr: false, extension: "mkv", videoSeconds: 1.53, audioSeconds: 1.535, videoOptions: ["-bf", "0"],
  });
  const timing = await probeVideoTiming(source);
  assert.equal(timing.cadence, "cfr");
  assert.equal(timing.target_rate, "30000/1001");
  assert.equal(timing.frame_count, 46);
  assert.equal(timing.time_base, "1/1000");
  assert.equal(timing.end_pts - timing.first_pts, 1535);
  await writeFile(options.mockTranscript, JSON.stringify({ words: [
    { type: "word", text: "Ending.", start: 1.385, end: 1.535 },
  ] }));

  const delivery = await runEdit(root, { ...options, renderFinal: false, captions: true });
  const workspace = jobWorkspace(root, options.project, delivery.job_id);
  const plan = await json(join(workspace.planPath, "edit-plan.json"));
  const probe = await json(join(workspace.analysisPath, "media-probe.json"));
  const transcript = await json(join(workspace.analysisPath, "transcript.normalized.json"));
  assert.equal(transcript.words[0].end_s, 1.535);
  assert.deepEqual(plan.segments.map((clip) => [clip.source_start_frame, clip.source_end_frame]), [[0, 46]]);
  assert.match(await readFile(join(workspace.outputPath, "captions.srt"), "utf8"), /--> 00:00:01,535\nEnding\./u);
  const clipped = { ...plan, segments: [{ ...plan.segments[0], source_end_frame: 45, source_end_ms: 1502 }] };
  assert.throws(() => verifyEditPlan(clipped, probe, timing, transcript), /partially kept source word/u);
  const beyondPicture = { words: [{ ...transcript.words[0], end_s: 1.536 }] };
  assert.throws(() => verifyEditPlan(plan, probe, timing, beyondPicture), /partially kept source word/u);

  const observations = await json(join(workspace.analysisPath, "observations.json"));
  const cut = buildEditPlan(transcript, observations, probe, { jobId: "trim-ending" }, {
    keep_ranges: [{ start_ms: 0, end_ms: 1535 }],
    remove_ranges: [{ start_ms: 1385, end_ms: 1535, reason: "Remove the final word." }],
  });
  assert.deepEqual(cut.editPlan.segments.map((clip) => [clip.source_start_frame, clip.source_end_frame]), [[0, 41]]);
});

test("keeps the final word after a dropped frame on a one-tick-per-frame clock", needsMediaTools, async (t) => {
  const { root, source, options } = await editFixture(t, {
    extension: "mov", rate: "25", select: "not(eq(n,25))", videoOptions: ["-bf", "0", "-video_track_timescale", "25"],
  });
  const timing = await probeVideoTiming(source);
  assert.equal(timing.time_base, "1/25");
  assert.equal(timing.frame_count, 99);
  assert.equal(timing.duration_s, 4);
  assert.equal(timing.cadence, "vfr");

  await writeFile(options.mockTranscript, JSON.stringify({ words: [
    { type: "word", text: "Ending.", start: 3.94, end: 3.99 },
  ] }));
  const delivery = await runEdit(root, { ...options, renderFinal: false, captions: true });
  const workspace = jobWorkspace(root, options.project, delivery.job_id);
  const job = await json(workspace.manifestPath);
  assert.equal(job.edit_media.kind, "cfr");
  const plan = await json(join(workspace.planPath, "edit-plan.json"));
  assert.equal(plan.source_timebase, "25/1");
  assert.equal(plan.segments.at(-1).source_end_frame, 100);
  assert.match(await readFile(join(workspace.outputPath, "captions.srt"), "utf8"), /Ending\./u);

  // Older jobs pinned the 99-frame original as their editing media.
  job.edit_media = { ...job.edit_media, kind: "original", path: job.source.path, sha256: job.source.sha256 };
  job.state = "planned";
  delete job.delivery;
  await writeFile(workspace.manifestPath, JSON.stringify(job));
  const saved = { project: options.project, job: job.job_id };
  await assert.rejects(runResume(root, saved), /Use replan/u);
  const revision = await runReplan(root, { ...options, ...saved });
  const revised = jobWorkspace(root, options.project, revision.job_id);
  assert.equal((await json(revised.manifestPath)).edit_media.kind, "cfr");
  assert.equal((await json(join(revised.planPath, "edit-plan.json"))).segments.at(-1).source_end_frame, 100);
});

test("keeps the ending in a keep-all VFR handoff", needsMediaTools, async (t) => {
  const { root, source, options } = await editFixture(t);
  const delivery = await runEdit(root, { ...options, captions: true });
  const workspace = jobWorkspace(root, options.project, delivery.job_id);
  const srt = await readFile(join(workspace.outputPath, "captions.srt"), "utf8");
  assert.match(srt, /Ending\./u);
  const job = await json(workspace.manifestPath);
  const originalProbe = await probeMedia(source);
  const originalMarker = await redMarker(source);
  const timeline = await readFile(delivery.fcpxml_path, "utf8");
  const xmlDuration = timeline.match(/<sequence[^>]* duration="([\d/]+)s"/u)?.[1];
  assert.ok(Math.abs(parseRational(xmlDuration) - originalMarker.duration) <= frameSeconds);
  const prepared = join(workspace.projectPath, job.edit_media.path);
  assert.ok(timeline.includes(pathToFileURL(prepared).href));
  const previewResult = await json(join(workspace.resolvePath, "render-result.json"));
  assert.equal(previewResult.source_path, prepared);
  const preview = await probeMedia(delivery.render_path);
  assert.ok(Math.abs(preview.video.duration_s - originalMarker.duration) <= frameSeconds);
  const previewMarker = await redMarker(delivery.render_path);
  assert.equal(previewMarker.lastIsRed, true);
  assert.ok(Math.abs(previewMarker.first - originalMarker.first) <= frameSeconds);

  assert.deepEqual(await runResume(root, { project: options.project, job: job.job_id }), delivery);
  const revision = await runReplan(root, { project: options.project, job: job.job_id });
  const revisionJob = await json(jobWorkspace(root, options.project, revision.job_id).manifestPath);
  assert.deepEqual(revisionJob.edit_media, job.edit_media);

  const unfinished = { ...job, state: "planned" };
  delete unfinished.delivery;
  await writeFile(workspace.manifestPath, JSON.stringify(unfinished));
  const cachedProbePath = join(workspace.analysisPath, "media-probe.json");
  const cachedProbe = await json(cachedProbePath);
  await writeFile(cachedProbePath, JSON.stringify({ ...cachedProbe, video: { ...cachedProbe.video, frames: 75 } }));
  await assert.rejects(runResume(root, { project: options.project, job: job.job_id }), /verify the saved editing probe/u);
  assert.equal(await readFile(delivery.fcpxml_path, "utf8"), timeline);

  const oldJob = { ...job };
  delete oldJob.edit_media;
  await writeFile(workspace.manifestPath, JSON.stringify(oldJob));
  await writeFile(join(workspace.analysisPath, "media-probe.json"), JSON.stringify(originalProbe));
  await rm(join(workspace.analysisPath, "source-video-timing.json"));
  const oldPlanPath = join(workspace.planPath, "edit-plan.json");
  const oldPlan = await json(oldPlanPath);
  oldPlan.segments.at(-1).source_end_frame = 75;
  await writeFile(oldPlanPath, JSON.stringify(oldPlan));

  assert.deepEqual(await runResume(root, { project: options.project, job: oldJob.job_id }), delivery);
  delete oldJob.delivery;
  oldJob.state = "planned";
  await writeFile(workspace.manifestPath, JSON.stringify(oldJob));
  await assert.rejects(runResume(root, { project: options.project, job: oldJob.job_id }), /replan/u);
  const recovered = await runReplan(root, { project: options.project, job: oldJob.job_id });
  const recoveredWorkspace = jobWorkspace(root, options.project, recovered.job_id);
  assert.match(await readFile(join(recoveredWorkspace.outputPath, "captions.srt"), "utf8"), /Ending\./u);
  const recoveredPlan = await json(join(recoveredWorkspace.planPath, "edit-plan.json"));
  assert.equal(recoveredPlan.segments.at(-1).source_end_frame, 120);
  assert.equal((await json(oldPlanPath)).segments.at(-1).source_end_frame, 75);
});

for (const kind of ["original", "cfr"]) {
  test(`resume and replan hash each distinct media file once with a pinned ${kind}`, needsMediaTools, async (t) => {
    const { root, options } = await editFixture(t, { vfr: kind === "cfr" });
    const delivery = await runEdit(root, { ...options, renderFinal: false });
    const workspace = jobWorkspace(root, options.project, delivery.job_id);
    const job = await json(workspace.manifestPath);
    assert.equal(job.edit_media.kind, kind);
    delete job.delivery;
    job.state = "planned";
    await writeFile(workspace.manifestPath, JSON.stringify(job));
    const editPath = join(workspace.projectPath, job.edit_media.path);
    const paths = new Set([join(workspace.projectPath, job.source.path), editPath]);
    const reads = t.mock.method(fs, "createReadStream");
    syncBuiltinESMExports();
    t.after(() => { reads.mock.restore(); syncBuiltinESMExports(); });
    const saved = { project: options.project, job: delivery.job_id };
    for (const command of [runResume, runReplan]) {
      reads.mock.resetCalls();
      await command(root, saved);
      const mediaReads = reads.mock.calls.map((call) => call.arguments[0]).filter((path) => paths.has(path));
      assert.deepEqual(mediaReads.sort(), [...paths].sort());
    }
    await writeFile(editPath, "modified media");
    await assert.rejects(runResume(root, saved), /Could not verify the (original|editing) media/u);
  });
}

test("picture QC accepts final-frame quantization and rejects overextended ranges", () => {
  const probe = { video: { fps: 30, frames: 119 }, format: { duration_s: 4.5 } };
  const timing = { duration_s: 3.95 };
  const segment = {
    source_start_frame: 0, source_end_frame: 119, timeline_start_frame: 0,
    source_start_ms: 0, source_end_ms: 3967, framing: { scale: 1 },
  };
  const plan = { source_timebase: "30/1", timeline_timebase: "30/1", segments: [segment] };
  assert.equal(verifyEditPlan(plan, probe, timing).selected_picture_seconds, 3.95);
  segment.source_end_ms = 3995;
  assert.throws(() => verifyEditPlan(plan, probe, timing), /not represented within one frame/u);
});

test("keep-all render QC compares directly with the original picture span", needsMediaTools, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "davinchi-vfr-qc-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const preview = join(root, "preview.mp4");
  await run("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "color=blue:s=96x64:r=30:d=4",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4", preview,
  ]);
  const renderTiming = { frames: 119, frame_rate: 30, original_picture_seconds: 3.95, covers_whole_picture: true };
  await assert.rejects(verifyRender(preview, renderTiming), /original picture within one frame/u);
});

test("the bridge request opens the same VFR media handed off in FCPXML", needsMediaTools, async (t) => {
  const { root, options } = await editFixture(t);
  await mkdir(join(root, ".work"));
  await writeFile(join(root, ".work", "resolve-bridge.token"), "offline-test-token");
  const bridgeRequests = [];
  t.mock.method(globalThis, "fetch", async (_url, { body }) => {
    const request = JSON.parse(body);
    bridgeRequests.push(request);
    const sourcePath = request.target.source_path.replace(/^\/workspace/u, root);
    const exportPath = request.target.project_export_path.replace(/^\/workspace/u, root);
    await writeFile(exportPath, "offline bridge export");
    const items = ["video", "audio"].flatMap((track) => request.segments.map((segment) => {
      const duration = segment.source_end_frame - segment.source_start_frame;
      return {
        track_type: track,
        source_path: sourcePath,
        start_frame: segment.timeline_start_frame,
        end_frame: segment.timeline_start_frame + duration,
        duration_frames: duration,
        source_start_frame: segment.source_start_frame,
        source_end_frame: segment.source_end_frame,
      };
    }));
    return new Response(JSON.stringify({
      source_path: sourcePath,
      timeline_snapshot: { start_frame: 0, frame_rate: 30, items },
    }));
  });
  const delivery = await runEdit(root, { ...options, resolveMode: "bridge", renderFinal: false, resolve: "http://host.docker.internal:8787" });
  const workspace = jobWorkspace(root, options.project, delivery.job_id);
  const { edit_media: editing } = await json(workspace.manifestPath);
  const timeline = await readFile(delivery.fcpxml_path, "utf8");
  assert.equal(bridgeRequests.length, 1);
  assert.equal(bridgeRequests[0].target.source_path, `/workspace/projects/${options.project}/${editing.path}`);
  assert.ok(timeline.includes(pathToFileURL(join(workspace.projectPath, editing.path)).href));
  assert.equal(bridgeRequests[0].segments.at(-1).source_end_frame, 120);
});

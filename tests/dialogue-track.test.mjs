import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

import * as probing from "../src/lib/probe.mjs";
import { renderFinalMedia } from "../src/lib/render.mjs";
import { run } from "../src/lib/runtime.mjs";

const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const transcript = fileURLToPath(new URL("fixtures/mock-transcript.json", import.meta.url));
const env = { ...process.env, WORKSPACE_RIGHTS_ATTESTED: "true", TRANSCRIBER: "mock", EDITOR_PROVIDER: "heuristic", EXPORT_TARGET: "both", RESOLVE_MODE: "fcpxml", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "", ELEVENLABS_API_KEY: "" };
const streams = [
  { stream_index: 1, audio_ordinal: 0, is_default: false, title: "Scratch" },
  { stream_index: 3, audio_ordinal: 1, is_default: true, title: "Dialogue", language: "eng" },
];
const mediaAvailable = ["ffmpeg", "ffprobe"].every((tool) => {
  try {
    execFileSync(tool, ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
});

test("resolves default audio ordinal one to absolute stream three", () => {
  assert.equal(typeof probing.selectDialogueTrack, "function", "selection is available before extraction");
  assert.equal(probing.selectDialogueTrack(streams).stream_index, 3);
  assert.equal(probing.selectDialogueTrack(streams, 0).stream_index, 1);
  assert.equal(probing.selectDialogueTrack(streams, 1).stream_index, 3);
  assert.equal(probing.selectDialogueTrack([{ ...streams[0], is_default: true }, streams[1]]).stream_index, 1);
  assert.equal(probing.selectDialogueTrack([streams[0], { ...streams[1], is_default: false }]).stream_index, 1);
  assert.throws(() => probing.selectDialogueTrack(streams, 2), /0.*Scratch.*1.*Dialogue/u);
  assert.throws(() => probing.selectDialogueTrack([], 0), /available audio tracks: none/iu);
});

async function fixture(t, {
  scratch = "anullsrc=r=48000:cl=mono", includeAudio = true, videoCodec = "libx264",
  vfr = false, dialogueStart = 0, videoRate = "30", dialogueCodec = "flac",
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "davinchi-dialogue-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const subtitles = join(root, "scene.srt");
  await writeFile(subtitles, "1\n00:00:00,000 --> 00:00:04,000\nOpening\n");
  const source = join(root, "source.mkv");
  const audio = [
    "-f", "lavfi", "-i", scratch,
    "-f", "lavfi", "-itsoffset", String(dialogueStart), "-i", "sine=frequency=950:sample_rate=44100,pan=stereo|c0=c0|c1=c0",
    "-i", subtitles,
    "-map", "0:v:0", "-map", "1:a:0", "-map", "3:s:0", "-map", "2:a:0",
    "-metadata:s:a:0", "title=Scratch", "-metadata:s:a:1", "title=Dialogue",
    "-metadata:s:a:1", "language=eng", "-disposition:a:0", "0", "-disposition:a:1", "default",
    "-c:a:0", "flac", "-c:a:1", dialogueCodec, "-c:s", "srt",
  ];
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `color=size=160x90:rate=${videoRate}`, ...(includeAudio ? audio : []),
    ...(vfr ? ["-vf", "select='lt(n,30)+mod(n,2)'", "-fps_mode", "passthrough"] : []),
    "-t", "5", "-c:v", videoCodec, "-pix_fmt", "yuv420p", source]);
  return { root, source };
}

function edit({ root, source }, args = [], overrides = {}) {
  return run(process.execPath, [cli, "edit", "--source", source, "--mock-transcript", transcript, ...args],
    { env: { ...env, DAVINCHI_DATA_DIR: root, ...overrides } });
}

async function currentJob(root, jobId) {
  const project = join(root, "projects", "source");
  const jobs = await readdir(join(project, ".work"));
  if (!jobId) assert.equal(jobs.length, 1);
  const work = join(project, ".work", jobId || jobs[0]);
  const manifest = JSON.parse(await readFile(join(work, "job.json"), "utf8"));
  return { work, manifest, project };
}

async function tone(path) {
  const { stdout } = await run("ffmpeg", ["-v", "error", "-i", path, "-t", "1.5", "-vn",
    "-ac", "1", "-ar", "16000", "-f", "s16le", "-"], { encoding: "buffer" });
  const frequencies = [];
  const windowSize = 3200;
  for (let start = 0; start + windowSize * 2 <= stdout.length; start += windowSize * 2) {
    let crossings = 0;
    let peak = 0;
    let previous = 0;
    for (let offset = start; offset < start + windowSize * 2; offset += 2) {
      const sample = stdout.readInt16LE(offset);
      peak = Math.max(peak, Math.abs(sample));
      if (previous <= 0 && sample > 0) crossings++;
      previous = sample;
    }
    if (peak > 200) frequencies.push(crossings * 16000 / windowSize);
  }
  frequencies.sort((a, b) => a - b);
  return frequencies[Math.floor(frequencies.length / 2)] || 0;
}

test("the CLI opts into captions and revisions inherit the parent setting", { skip: !mediaAvailable }, async (t) => {
  const inputs = await fixture(t);
  for (const [argumentsForEdit, captions] of [[[], false], [["--captions"], true]]) {
    const { stdout } = await edit(inputs, argumentsForEdit);
    const jobId = stdout.match(/\[([^\]]+)\] delivery status/u)[1];
    const { manifest, project } = await currentJob(inputs.root, jobId);
    assert.equal(manifest.settings.captions, captions);
    const revision = await run(process.execPath, [cli, "replan", "--project", "source", "--job", jobId],
      { env: { ...env, DAVINCHI_DATA_DIR: inputs.root } });
    const revisionId = revision.stdout.match(/\[([^\]]+)\] delivery status/u)[1];
    const { manifest: revised } = await currentJob(inputs.root, revisionId);
    assert.equal(revised.settings.captions, captions);
    for (const id of [jobId, revisionId]) {
      const outputPath = join(project, "edits", id);
      const output = JSON.parse(await readFile(join(outputPath, "delivery.json"), "utf8"));
      const path = join(outputPath, "captions.srt");
      assert.equal(output.outputs.includes("captions.srt"), captions);
      if (captions) assert.match(await readFile(path, "utf8"), /-->/u);
      else await assert.rejects(readFile(path), { code: "ENOENT" });
    }
  }
});

test("renders the same frequency sent for transcription", { skip: !mediaAvailable }, async (t) => {
  const inputs = await fixture(t);
  await edit(inputs, ["--render-final"]);
  const { work, manifest, project } = await currentJob(inputs.root);
  const analysisToneHz = await tone(join(work, "analysis", "audio.wav"));
  const previewToneHz = await tone(manifest.delivery.render_path);
  assert.ok(Math.abs(previewToneHz - analysisToneHz) < 10, `preview ${previewToneHz} Hz, analysis ${analysisToneHz} Hz`);
  assert.ok(Math.abs(analysisToneHz - 950) < 10);
  assert.equal(manifest.settings.dialogue_track.stream_index, 3);
  assert.equal(manifest.edit_media.source_audio_stream_index, 3);
  assert.equal(manifest.edit_media.audio_stream_index, 1);
  const prepared = join(project, manifest.edit_media.path);
  const preparedProbe = await probing.probeMedia(prepared);
  assert.equal(preparedProbe.video.codec, "h264");
  assert.equal(preparedProbe.audio_streams.length, 1);
  assert.equal(preparedProbe.audio.sample_rate, 44100);
  assert.equal(preparedProbe.audio.channel_layout, "stereo");
  assert.equal(await tone(prepared), 950);
  const xml = await readFile(manifest.delivery.fcpxml_path, "utf8");
  assert.ok(xml.includes(pathToFileURL(prepared).href));
  const original = await probing.probeMedia(join(project, manifest.source.path));
  assert.deepEqual(original.audio_streams.map(({ stream_index }) => stream_index), [1, 3]);
});

test("the CLI delivers matching Final Cut Pro and Resolve timelines for edits and revisions", { skip: !mediaAvailable }, async (t) => {
  const inputs = await fixture(t);
  const first = await edit(inputs, []);
  const { manifest } = await currentJob(inputs.root);
  const revision = await run(process.execPath, [cli, "replan", "--project", "source", "--job", manifest.job_id],
    { env: { ...env, DAVINCHI_DATA_DIR: inputs.root } });
  for (const { stdout } of [first, revision]) {
    const jobId = stdout.match(/\[([^\]]+)\] delivery status/u)[1];
    const { manifest: job, project } = await currentJob(inputs.root, jobId);
    const output = join(project, "edits", jobId);
    const bundle = join(output, "final-cut-pro", "timeline.fcpxmld");
    assert.equal(job.delivery.final_cut_pro_path, bundle);
    assert.ok(stdout.includes(`Final Cut Pro timeline: ${bundle}`));
    assert.ok(stdout.includes("Optional Mac import: node host/import-final-cut.mjs"));
    const inventory = JSON.parse(await readFile(join(output, "delivery.json"), "utf8"));
    assert.ok(inventory.outputs.includes("final-cut-pro/timeline.fcpxmld"));
    const xml = await readFile(join(bundle, "Info.fcpxml"), "utf8");
    assert.equal(xml, await readFile(job.delivery.fcpxml_path, "utf8"));
    assert.ok(xml.includes(pathToFileURL(join(project, job.edit_media.path)).href));
  }
});

test("a rotated phone recording stays portrait across both timelines and a preview with punch-ins", { skip: !mediaAvailable }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "davinchi-portrait-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source.mp4");
  const landscape = join(root, "landscape.mp4");
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30",
    "-f", "lavfi", "-i", "sine=frequency=600:sample_rate=48000", "-t", "5", "-c:v", "libx264", "-c:a", "aac", landscape]);
  await run("ffmpeg", ["-v", "error", "-i", landscape, "-c", "copy", "-metadata:s:v:0", "rotate=90", source]);
  await edit({ root, source });
  const { manifest } = await currentJob(root);
  const xml = await readFile(manifest.delivery.fcpxml_path, "utf8");
  assert.equal(xml, await readFile(join(manifest.delivery.final_cut_pro_path, "Info.fcpxml"), "utf8"));
  assert.match(xml, /<format id="r1" [^>]*width="180" height="320"/u);
  assert.match(xml, /<sequence format="r1"/u);
  const outputPath = join(root, "preview.mp4");
  const probe = await probing.probeMedia(source);
  await renderFinalMedia({
    sourcePath: source, outputPath, probe, projectAssetsPath: join(root, "assets"),
    plan: { source_timebase: "30/1", timeline_timebase: "30/1", segments: [
      { source_start_frame: 0, source_end_frame: 60, framing: { scale: 1 } },
      { source_start_frame: 70, source_end_frame: 130, framing: { scale: 1.15 } },
    ] },
  });
  const { video } = await probing.probeMedia(outputPath);
  assert.deepEqual([video.width, video.height, video.rotation], [180, 320, 0]);
});

test("selects only the requested timeline and keeps that choice through resume and replan", { skip: !mediaAvailable }, async (t) => {
  const inputs = await fixture(t);
  const { root } = inputs;
  await writeFile(join(root, ".env"), "EXPORT_TARGET=final-cut-pro\nRESOLVE_MODE=bridge\n");
  const configured = { PROJECT_ROOT: root, EXPORT_TARGET: undefined, RESOLVE_MODE: undefined };
  const command = (args, target) => run(process.execPath, [cli, ...args],
    { env: { ...env, DAVINCHI_DATA_DIR: root, EXPORT_TARGET: target } });
  async function checkExport({ stdout, stderr }, target) {
    const jobId = stdout.match(/\[([^\]]+)\] delivery status/u)[1];
    const { manifest, work, project } = await currentJob(root, jobId);
    const output = join(project, "edits", jobId);
    const inventory = JSON.parse(await readFile(join(output, "delivery.json"), "utf8"));
    const review = join(work, "validation/render-review.json");
    if (manifest.settings.render_final) {
      const report = JSON.parse(await readFile(review, "utf8"));
      assert.equal(report.job_id, jobId);
      assert.ok(report.windows.length >= 5);
      for (const window of report.windows) {
        assert.ok(window.audio.samples > 0);
        assert.ok(window.sources.length);
        assert.ok((await readFile(join(work, "validation", window.frames[0].path))).length > 20);
      }
      assert.equal(report.manual_checks[0].kind, "overlay");
      assert.ok(!inventory.outputs.includes("render-review.json"));
      if (manifest.delivery.warnings?.some(message => message.includes("Caption export skipped"))) {
        assert.match(stderr, /render-review.json/u);
        assert.match(stderr, /Caption export skipped/u);
        assert.doesNotMatch(JSON.stringify(inventory.warnings), /Today|wrong/u);
        const error = report.findings.find(f => f.kind === "caption_error");
        assert.ok(report.windows.some(w => w.anchor === error.window));
      } else {
        assert.ok(report.windows.some(w => w.captions.length));
        await writeFile(join(output, "captions.srt"), "1\n00:00:00,300 --> 00:00:00,500\nwrong");
        await writeFile(review, "stale");
      }
    } else await assert.rejects(readFile(review), { code: "ENOENT" });
    assert.equal(manifest.settings.export_target, target);
    assert.equal(stdout.includes(`node host/import-final-cut.mjs --project source --job ${jobId}`), target === "final-cut-pro");
    for (const [editor, file, key, label] of [
      ["final-cut-pro", "final-cut-pro/timeline.fcpxmld", "final_cut_pro_path", "Final Cut Pro timeline"],
      ["resolve", "resolve/timeline.fcpxml", "fcpxml_path", "Resolve timeline handoff"],
    ]) {
      const selected = editor === target;
      assert.equal(stdout.includes(label), selected);
      assert.equal(inventory.outputs.includes(file), selected);
      assert.equal(manifest.delivery[key], selected ? join(output, file) : undefined);
      const xml = editor === "resolve" ? join(output, file) : join(output, file, "Info.fcpxml");
      if (selected) assert.match(await readFile(xml, "utf8"), /<asset-clip/u);
      else await assert.rejects(readFile(xml), { code: "ENOENT" });
    }
    return { jobId, manifest, work };
  }

  const first = await checkExport(await edit(inputs, ["--render-final", "--captions"], configured), "final-cut-pro");
  assert.equal(first.manifest.delivery.status, "preview_verified");
  const jobArgs = ["--project", "source", "--job", first.jobId];
  first.manifest.state = "ready_to_publish";
  await writeFile(join(first.work, "job.json"), JSON.stringify(first.manifest));
  await checkExport(await command(["resume", ...jobArgs], "resolve"), "final-cut-pro");
  await checkExport(await command(["replan", ...jobArgs], "resolve"), "final-cut-pro");
  await checkExport(await command(["replan", ...jobArgs, "--target", "resolve"], "final-cut-pro"), "resolve");
  await checkExport(await edit(inputs, ["--target", "resolve"], { EXPORT_TARGET: "final-cut-pro" }), "resolve");
});

test("the CLI rejects invalid or missing export targets and target overrides on resume", async () => {
  for (const args of [["edit", "--target"], ["edit", "--target", "--captions"], ["edit", "--target", "other"]]) {
    await assert.rejects(run(process.execPath, [cli, ...args], { env }), /target.*final-cut-pro.*resolve.*both/iu);
  }
  await assert.rejects(run(process.execPath, [cli, "resume", "--target", "resolve"], { env }), /saved export target/iu);
});

test("a missing argument cannot consume the offline flag", async () => {
  await assert.rejects(run(process.execPath, [cli, "edit", "--mock-transcript", "--dry-run"], { env }), /--mock-transcript requires a value/u);
});

test("a fresh edit can switch dialogue on the same source", { skip: !mediaAvailable }, async (t) => {
  const inputs = await fixture(t, { scratch: "sine=frequency=435:sample_rate=48000" });
  const jobs = [];
  for (const [ordinal, expected] of [["0", 435], ["1", 950]]) {
    const { stdout } = await edit(inputs, ["--audio-track", ordinal, "--render-final"]);
    const jobId = stdout.match(/\[([^\]]+)\] delivery status/u)[1];
    const { work, manifest } = await currentJob(inputs.root, jobId);
    jobs.push(manifest);
    assert.equal(manifest.settings.dialogue_track.audio_ordinal, Number(ordinal));
    assert.ok(Math.abs(await tone(join(work, "analysis", "audio.wav")) - expected) < 10);
    assert.ok(Math.abs(await tone(manifest.delivery.render_path) - expected) < 10);
  }
  assert.notEqual(jobs[0].job_id, jobs[1].job_id);
  assert.equal(jobs[0].source.sha256, jobs[1].source.sha256);
  assert.notEqual(jobs[0].edit_media.sha256, jobs[1].edit_media.sha256);
});

test("rejects malformed or unavailable audio tracks before transcription", { skip: !mediaAvailable }, async (t) => {
  const inputs = await fixture(t);
  for (const option of [["-1"], ["1.5"], [], ["no"], ["2"], ["--render-final"]]) {
    await assert.rejects(edit(inputs, ["--audio-track", ...option]), /available audio tracks: 0.*Scratch.*1.*Dialogue/iu);
  }
  const noAudio = await fixture(t, { includeAudio: false });
  await assert.rejects(edit(noAudio, ["--audio-track", "0"]), /available audio tracks: none/iu);
});

test("resume and replan retain the explicitly selected track", { skip: !mediaAvailable }, async (t) => {
  const inputs = await fixture(t, { scratch: "sine=frequency=435:sample_rate=48000" });
  await edit(inputs, ["--audio-track", "0"]);
  const { work, manifest, project } = await currentJob(inputs.root);
  const manifestPath = join(work, "job.json");
  const completed = manifest.delivery;
  delete manifest.delivery;
  manifest.state = "planned";
  await writeFile(manifestPath, JSON.stringify(manifest));

  const persisted = ["--project", "source", "--job", manifest.job_id];
  await run(process.execPath, [cli, "resume", ...persisted], { env: { ...env, DAVINCHI_DATA_DIR: inputs.root } });
  const resumed = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.equal(resumed.settings.dialogue_track.audio_ordinal, 0);
  assert.equal(resumed.edit_media.sha256, manifest.edit_media.sha256);
  assert.equal(resumed.delivery.fcpxml_path, completed.fcpxml_path);

  await run(process.execPath, [cli, "replan", ...persisted], { env: { ...env, DAVINCHI_DATA_DIR: inputs.root } });
  const revision = (await readdir(join(project, ".work"))).find((id) => id !== manifest.job_id);
  const revised = JSON.parse(await readFile(join(project, ".work", revision, "job.json"), "utf8"));
  assert.equal(revised.settings.dialogue_track.audio_ordinal, 0);
  assert.equal(revised.edit_media.source_audio_stream_index, 1);
  assert.equal(await tone(join(project, revised.edit_media.path)), 435);
  assert.equal(await tone(join(project, ".work", revision, "analysis", "audio.wav")), 435);
});

test("legacy replan reuses only a transcript backed by the selected WAV", { skip: !mediaAvailable }, async (t) => {
  const inputs = await fixture(t, { scratch: "sine=frequency=435:sample_rate=48000" });
  await edit(inputs, []);
  const { work, manifest, project } = await currentJob(inputs.root);
  const manifestPath = join(work, "job.json");
  delete manifest.settings.dialogue_track;
  delete manifest.edit_media;
  await writeFile(manifestPath, JSON.stringify(manifest));

  const envWithRoot = { ...env, DAVINCHI_DATA_DIR: inputs.root };
  const replan = ["replan", "--project", "source", "--job", manifest.job_id];
  const nextTranscript = join(inputs.root, "replacement.json");
  const replacement = JSON.parse(await readFile(transcript, "utf8"));
  replacement.text = "A fresh provider response";
  await writeFile(nextTranscript, JSON.stringify(replacement));
  const result = () => run(process.execPath, [cli, ...replan, "--mock-transcript", nextTranscript], { env: envWithRoot });
  const revisedTranscript = async (result) => {
    const jobId = result.stdout.match(/\[([^\]]+)\] delivery status/u)[1];
    return JSON.parse(await readFile(join(project, ".work", jobId, "analysis", "transcript.raw.json"), "utf8"));
  };

  const matching = await result();
  assert.equal((await revisedTranscript(matching)).text, "Today um we are testing the editor");

  await run("ffmpeg", ["-v", "error", "-y", "-i", inputs.source, "-map", "0:1", "-ac", "1",
    "-ar", "16000", "-c:a", "pcm_s16le", join(work, "analysis", "audio.wav")]);
  const mismatched = await result();
  assert.equal((await revisedTranscript(mismatched)).text, replacement.text);
  const completed = await run(process.execPath, [cli, "resume", "--project", "source", "--job", manifest.job_id], { env: envWithRoot });
  assert.ok(completed.stdout.includes(manifest.delivery.fcpxml_path));
});

test("prepares one dialogue track when normalizing VFR picture", { skip: !mediaAvailable }, async (t) => {
  const inputs = await fixture(t, { vfr: true });
  await edit(inputs, ["--render-final"]);
  const { work, manifest, project } = await currentJob(inputs.root);
  const preparedPath = join(project, manifest.edit_media.path);
  const prepared = await probing.probeMedia(preparedPath);
  const original = await probing.probeVideoTiming(inputs.source);
  assert.equal(original.cadence, "vfr");
  assert.equal(manifest.edit_media.kind, "cfr");
  assert.equal(prepared.audio_streams.length, 1);
  assert.equal(prepared.video.codec, "prores");
  assert.ok(Math.abs(prepared.video.duration_s - original.duration_s) <= 1 / 30);
  assert.equal(await tone(join(work, "analysis", "audio.wav")), 950);
  assert.ok(Math.abs(await tone(manifest.delivery.render_path) - 950) < 10);
});

test("copies the selected stream timing when MOV requires a video encoder", { skip: !mediaAvailable }, async (t) => {
  const inputs = await fixture(t, { videoCodec: "libvpx", dialogueStart: 0.217 });
  await edit(inputs);
  const { manifest, project } = await currentJob(inputs.root);
  const prepared = await probing.probeMedia(join(project, manifest.edit_media.path));
  const original = await probing.probeMedia(inputs.source);
  assert.equal(original.video.codec, "vp8");
  assert.equal(prepared.video.codec, "prores");
  assert.equal(prepared.audio_streams.length, 1);
  const mediaOffset = prepared.audio.start_time_s - prepared.video.start_time_s;
  assert.ok(Math.abs(mediaOffset - 0.217) <= 0.001, `prepared audio offset is ${mediaOffset}s`);
  assert.ok(Math.abs(prepared.audio.duration_s - original.audio.duration_s) <= 0.002);
});

test("Resolve bridge receives the same single-track file as FCPXML and renders once across a review retry", { skip: !mediaAvailable }, async (t) => {
  const inputs = await fixture(t);
  const tokenPath = join(inputs.root, ".work");
  await mkdir(tokenPath);
  await writeFile(join(tokenPath, "resolve-bridge.token"), "offline-fixture");
  let request;
  let renders = 0;
  const server = createServer(async (req, res) => {
    try {
      const body = [];
      for await (const chunk of req) body.push(chunk);
      request = JSON.parse(Buffer.concat(body));
      const { source_path: sourcePath, project_export_path: exportPath } = request.target;
      const jobId = request.plan_id;
      const exportFile = join(inputs.root, "projects", "source", "edits", jobId, "resolve", basename(exportPath));
      await writeFile(exportFile, "fixture export");
      if (request.target.render_path) {
        renders++;
        const last = request.segments.at(-1);
        const frames = last.timeline_start_frame + last.source_end_frame - last.source_start_frame;
        await run("ffmpeg", [
          "-v", "error", "-f", "lavfi", "-i", "color=size=160x90:rate=30",
          "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", String(frames / 30),
          "-c:v", "libx264", "-threads", "1", "-c:a", "aac",
          join(inputs.root, "projects", "source", "edits", jobId, "final.mp4"),
        ]);
        const validation = join(inputs.root, "projects", "source", ".work", jobId, "validation");
        if (renders === 1) {
          await writeFile(join(validation, "render-frames"), "interrupt the first review");
        } else {
          // Simulate a sidecar vanishing after planning while the bridge renders.
          await rm(join(inputs.root, "projects", "source", "edits", jobId, "captions.srt"));
        }
      }
      const items = ["video", "audio"].flatMap((track) => request.segments.map((segment) => {
        const duration = segment.source_end_frame - segment.source_start_frame;
        return {
          track_type: track, start_frame: segment.timeline_start_frame, end_frame: segment.timeline_start_frame + duration,
          duration_frames: duration, source_start_frame: segment.source_start_frame, source_end_frame: segment.source_end_frame,
          source_path: sourcePath,
        };
      }));
      res.end(JSON.stringify({ source_path: sourcePath, timeline_snapshot: { start_frame: 0, frame_rate: 30, items } }));
    } catch (error) {
      res.statusCode = 500;
      res.end(error.message);
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const args = ["--resolve-mode", "bridge", "--resolve", endpoint];
  await edit(inputs, args);
  const { manifest, project } = await currentJob(inputs.root);
  const preparedPath = join(project, manifest.edit_media.path);
  const xml = await readFile(manifest.delivery.fcpxml_path, "utf8");
  assert.ok(xml.includes(pathToFileURL(preparedPath).href));
  assert.equal(request.target.source_path, `/workspace/projects/source/${manifest.edit_media.path}`);
  assert.equal(await tone(preparedPath), 950);

  await assert.rejects(edit(inputs, [...args, "--render-final"]), /render-frames/u);
  const jobId = request.plan_id;
  const { work } = await currentJob(inputs.root, jobId);
  await rm(join(work, "validation", "render-frames"));
  await run(process.execPath, [cli, "resume", "--project", "source", "--job", jobId, "--resolve", endpoint],
    { env: { ...env, DAVINCHI_DATA_DIR: inputs.root } });
  assert.equal(renders, 1);
  const resumed = await currentJob(inputs.root, jobId);
  assert.equal(resumed.manifest.state, "delivered");
  assert.ok(resumed.manifest.delivery.render_review.windows > 0);

  await edit(inputs, [...args, "--render-final", "--captions"]);
  const changed = await currentJob(inputs.root, request.plan_id);
  assert.deepEqual(changed.manifest.delivery.render_review.repairs, ["restore_captions"]);
  assert.match(await readFile(join(project, "edits", request.plan_id, "captions.srt"), "utf8"), /-->/u);
  assert.equal(renders, 2);
});

test("keeps all rounded fractional-rate frames when remuxing dialogue", { skip: !mediaAvailable }, async (t) => {
  const inputs = await fixture(t, { videoRate: "30000/1001" });
  await edit(inputs);
  const { manifest, project } = await currentJob(inputs.root);
  const original = await probing.probeVideoTiming(inputs.source);
  const preparedPath = join(project, manifest.edit_media.path);
  const prepared = await probing.probeVideoTiming(preparedPath);
  assert.equal(prepared.cadence, "cfr");
  assert.equal(prepared.target_rate, "30000/1001");
  assert.equal(prepared.frame_count, original.frame_count);
  assert.equal((await probing.probeMedia(preparedPath)).video.codec, "h264");
});

test("keeps the selected Opus stream's decoded timing after PCM conversion", { skip: !mediaAvailable }, async (t) => {
  const inputs = await fixture(t, { dialogueStart: 0.217, dialogueCodec: "libopus" });
  const original = await probing.probeMedia(inputs.source);
  const { stdout } = await run("ffprobe", [
    "-v", "error", "-select_streams", "3", "-read_intervals", "%+#32",
    "-show_frames", "-show_entries", "frame=best_effort_timestamp_time", "-of", "json", inputs.source,
  ]);
  const decodedStart = Number(JSON.parse(stdout).frames[0].best_effort_timestamp_time);
  assert.ok(Math.abs(decodedStart - original.audio.start_time_s) > 0.002);

  await edit(inputs);
  const { manifest, project } = await currentJob(inputs.root);
  const prepared = await probing.probeMedia(join(project, manifest.edit_media.path));
  assert.equal(manifest.edit_media.kind, "selected_audio");
  assert.equal(manifest.edit_media.source_audio_stream_index, 3);
  assert.equal(prepared.audio_streams.length, 1);
  assert.match(prepared.audio.codec, /^pcm/u);
  assert.equal(prepared.audio.channel_layout, "stereo");
  assert.ok(Math.abs(prepared.audio.start_time_s - decodedStart) <= 0.001);
});

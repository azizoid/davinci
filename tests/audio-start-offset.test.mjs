import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { proveLegacyAudioMapping } from "../src/lib/audio-alignment.mjs";
import * as probe from "../src/lib/probe.mjs";
import { runEdit, runReplan, runResume } from "../src/lib/pipeline.mjs";
import { parseRational, run, sha256, writeJson } from "../src/lib/runtime.mjs";
import { normalizeTranscript } from "../src/lib/transcribe.mjs";
import { jobWorkspace, storeSource } from "../src/lib/workspace.mjs";

const toolsAvailable = ["ffmpeg", "ffprobe"].every((tool) => spawnSync(tool, ["-version"]).status === 0);
const needsMediaTools = { skip: toolsAvailable ? false : "FFmpeg and FFprobe are required" };

async function workDirectory(t) {
  const path = await mkdtemp(join(tmpdir(), "audio-start-offset-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function makeSource(path, { videoStart = 0, audioStart = 0, codec = "pcm_s16le", signal = "if(lt(n,4000),0.4,0)", pictureDuration = 4, audioDuration = 2, inputRate = 16000, audioFilters = "" } = {}) {
  await run("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-itsoffset", String(videoStart),
    "-i", `color=size=320x240:rate=24:duration=${pictureDuration}`,
    "-f", "lavfi", "-itsoffset", String(audioStart),
    "-i", `aevalsrc='${signal}':s=${inputRate}:d=${audioDuration}${audioFilters}`,
    "-c:v", "libx264", "-threads", "1", "-c:a", codec, "-copyts", "-avoid_negative_ts", "disabled",
    ...(path.endsWith(".mov") ? ["-video_track_timescale", "48000", "-movie_timescale", "48000"] : []), path,
  ]);
}

async function samples(path, rate = 16000) {
  const { stdout } = await run("ffmpeg", ["-v", "error", "-i", path, "-map", "0:a:0", "-ar", String(rate), "-ac", "1", "-c:a", "pcm_s16le", "-f", "s16le", "-"], { encoding: "buffer" });
  return new Int16Array(stdout.buffer, stdout.byteOffset, stdout.byteLength / 2);
}

function activeSample(values, from = 0, threshold = 1000) {
  const index = values.subarray(from).findIndex((value) => Math.abs(value) > threshold);
  return index < 0 ? index : from + index;
}

for (const fixture of [
  { title: "pads one second before the first presented PCM sample", audioStart: 1, expected: 16000, pad: 16000, trim: 0 },
  { title: "clips a marker crossing the left picture edge and keeps later audio aligned", videoStart: 0.25, expected: 0, later: 12000, signal: "if(lt(n,8000)+between(n,16000,19000),0.4,0)", pad: 0, trim: 4000 },
  { title: "preserves real leading silence with a shared nonzero start", videoStart: 2, audioStart: 2, expected: 4000, signal: "if(between(n,4000,8000),0.4,0)", pad: 0, trim: 0 },
  { title: "keeps a zero offset at zero", expected: 0, pad: 0, trim: 0 },
  { title: "rounds a fractional offset once", audioStart: 1 + 1 / 48000, inputRate: 48000, expected: 16000, pad: 16000, trim: 0 },
  { title: "aligns a delayed AAC marker without adding a second priming delay", audioStart: 1, expected: 16000, codec: "aac", signal: "if(lt(n,4000),0.4*sin(2*PI*440*n/16000),0)", tolerance: 32 },
]) {
  test(fixture.title, needsMediaTools, async (t) => {
    const directory = await workDirectory(t);
    const mediaPath = join(directory, "input.mov");
    const wavPath = join(directory, "analysis.wav");
    await makeSource(mediaPath, fixture);
    const alignment = await probe.probeAudioAlignment(mediaPath, 0, 1);
    const result = await probe.extractAnalysisAudio(mediaPath, wavPath, 1, alignment);
    const values = await samples(wavPath);
    const first = activeSample(values);
    assert.ok(Math.abs(first - fixture.expected) <= (fixture.tolerance ?? 1), `audible sample ${first}, expected ${fixture.expected}`);
    assert.equal(values.length, 64000);
    if (fixture.videoStart === 2) {
      const seconds = ({ pts, time_base }) => Number(pts) * parseRational(time_base);
      assert.equal(seconds(alignment.video_start), 2);
      assert.equal(seconds(alignment.audio_start), 2);
    }
    if (fixture.inputRate === 48000) assert.ok(Math.abs(alignment.offset_s - (1 + 1 / 48000)) < 1e-10);
    if (fixture.pad !== undefined) assert.equal(result.applied_pad_samples, fixture.pad);
    if (fixture.trim !== undefined) assert.equal(result.applied_trim_samples, fixture.trim);
    if (fixture.later) assert.equal(activeSample(values, 8000), fixture.later);
    assert.equal(activeSample(values, 48000), -1);
  });
}

test("writes a silent picture span when all presented audio is before picture", needsMediaTools, async (t) => {
  const directory = await workDirectory(t);
  const mediaPath = join(directory, "input.mov");
  const wavPath = join(directory, "analysis.wav");
  await makeSource(mediaPath, { videoStart: 2, audioDuration: 1 });
  const alignment = await probe.probeAudioAlignment(mediaPath, 0, 1);
  await probe.extractAnalysisAudio(mediaPath, wavPath, 1, alignment);
  const values = await samples(wavPath);
  assert.equal(values.length, 64000);
  assert.equal(activeSample(values), -1);
});

test("uses the last decoded frame when Matroska omits video stream duration", needsMediaTools, async (t) => {
  const directory = await workDirectory(t);
  const mediaPath = join(directory, "input.mkv");
  await makeSource(mediaPath, { audioStart: 1 });
  const metadata = await probe.probeMedia(mediaPath);
  assert.equal(metadata.video.duration_s, null);
  const alignment = await probe.probeAudioAlignment(mediaPath, 0, 1);
  assert.ok(Math.abs(alignment.picture_duration_s - 4) <= 0.001);
  assert.equal(alignment.offset_s, 1);
});

test("fills later timestamp gaps and refuses constant-shift migration for the legacy WAV", needsMediaTools, async (t) => {
  const directory = await workDirectory(t);
  const mediaPath = join(directory, "input.mkv");
  const legacyWavPath = join(directory, "legacy.wav");
  const alignedWavPath = join(directory, "aligned.wav");
  await makeSource(mediaPath, {
    signal: "0.4",
    audioFilters: ",aselect='lt(t,0.25)+gte(t,0.75)'",
  });
  const alignment = await probe.probeAudioAlignment(mediaPath, 0, 1);
  await probe.extractAnalysisAudio(mediaPath, legacyWavPath, 1);
  await probe.extractAnalysisAudio(mediaPath, alignedWavPath, 1, alignment);
  const aligned = await samples(alignedWavPath);
  assert.equal(activeSample(aligned), 0);
  assert.equal(activeSample(aligned, 6400), 12288);
  assert.equal(await proveLegacyAudioMapping({
    sourcePath: mediaPath, editPath: mediaPath, legacyWavPath, sourceAudioIndex: 1, alignment,
  }), null);
});

function readJson(path) {
  return readFile(path, "utf8").then(JSON.parse);
}

function fixtureTranscript(start) {
  return {
    text: "Marker.",
    words: [
      { type: "word", text: "Marker.", start, end: start + 0.175, logprob: -0.02 },
      { type: "audio_event", text: "(click)", start, end: start + 0.1 },
    ],
  };
}

test("legacy shifts clip words and events against picture boundaries", () => {
  const raw = { words: [
    { type: "word", text: "Before", start: 0, end: 0.125 },
    { type: "word", text: "Marker", start: 0.125, end: 0.5 },
    { type: "audio_event", text: "(click)", start: 1, end: 1.5 },
    { type: "audio_event", text: "(outside)", start: 1.5, end: 2 },
  ] };
  const transcript = normalizeTranscript(raw, { origin: -0.25, duration: 1 });
  assert.deepEqual(transcript.words.map(({ text, start_s, end_s }) => [text, start_s, end_s]), [["Marker", 0, 0.25]]);
  assert.deepEqual(transcript.timing_markers.map(({ text, start_s, end_s }) => [text, start_s, end_s]), [["(click)", 0.75, 1]]);
});

function mockProviders(t, { cut = 0, allowSpeech = true } = {}) {
  const values = {
    WORKSPACE_RIGHTS_ATTESTED: "true", TRANSCRIBER: "elevenlabs", EDITOR_PROVIDER: "openai", EXPORT_TARGET: "both", RESOLVE_MODE: "fcpxml",
    OPENAI_API_KEY: "offline-editor-test", ELEVENLABS_API_KEY: "offline-speech-test",
  };
  const old = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const submittedTimes = [];
  t.mock.method(globalThis, "fetch", async (url, request) => {
    if (new URL(url).hostname === "api.elevenlabs.io") {
      if (!allowSpeech) throw new Error("Offline transcriber unavailable");
      const wav = Buffer.from(await request.body.get("file").arrayBuffer());
      const start = wav.indexOf("data") + 8;
      const pcm = new Int16Array(wav.buffer, wav.byteOffset + start, (wav.length - start) / 2);
      const time = activeSample(pcm) / 16000;
      submittedTimes.push(time);
      return Response.json(fixtureTranscript(time));
    }
    assert.equal(new URL(url).hostname, "api.openai.com");
    const prompt = JSON.parse(request.body).input[1].content[0].text;
    const phraseIds = [...prompt.matchAll(/^(phrase-\d+) \[/gmu)].map((item) => item[1]);
    const range = (start_ms, end_ms, reason, phrase_ids) => ({ start_ms, end_ms, reason, confidence: 1, phrase_ids });
    const output = {
      keep_ranges: [range(cut, 4000, "Keep coherent marker.", phraseIds)],
      remove_ranges: cut ? [range(0, cut, "Remove opening silence.", phraseIds.slice(0, 1))] : [],
      review_ranges: [],
      chapters: [],
      summary: "Marker test.",
      warnings: [],
    };
    return Response.json({ output_text: JSON.stringify(output) });
  });
  return submittedTimes;
}

async function cueStartMs(workspace) {
  const srt = await readFile(join(workspace.outputPath, "captions.srt"), "utf8");
  const parts = /^(\d+):(\d+):(\d+),(\d+) -->/mu.exec(srt)?.slice(1).map(Number);
  assert.ok(parts, srt);
  return ((parts[0] * 60 + parts[1]) * 60 + parts[2]) * 1000 + parts[3];
}

async function assertAnalysis(workspace, expectedRawStart) {
  const manifest = await readJson(join(workspace.analysisPath, "audio-analysis-manifest.json"));
  const wav = join(workspace.analysisPath, "audio.wav");
  const raw = await readJson(join(workspace.analysisPath, "transcript.raw.json"));
  const transcript = await readJson(join(workspace.analysisPath, "transcript.normalized.json"));
  const observations = await readJson(join(workspace.analysisPath, "observations.json"));
  const expected = expectedRawStart === 0 && manifest.offset_s === 0 ? 0 : 1;
  assert.equal(raw.words[0].start, expectedRawStart);
  assert.equal(raw.words[1].start, expectedRawStart);
  assert.equal(transcript.words[0].start_s, expected);
  assert.equal(transcript.timing_markers[0].start_s, expected);
  assert.equal(observations.observations.find((item) => item.types.includes("speech")).start_ms, expected * 1000);
  assert.ok(Math.abs(activeSample(await samples(wav)) - expected * 16000) <= 1);
  assert.equal(manifest.wav_sha256, await sha256(wav));
  assert.equal(manifest.analysis_origin_s, 0);
  assert.equal(manifest.sample_count, 64000);
  return { manifest, raw };
}

for (const cut of [0, 500]) {
  test(cut ? "removing the first half-second moves the cue by half a second" : "delayed dialogue reaches the provider, SRT and preview at the picture position", needsMediaTools, async (t) => {
    const root = await workDirectory(t);
    const times = mockProviders(t, { cut });
    const mediaPath = join(root, "fixture.mov");
    await makeSource(mediaPath, { audioStart: 1, signal: "if(lt(n,4000),0.4*sin(2*PI*440*n/16000),0)+if(between(n,24000,28000),0.4*sin(2*PI*440*n/16000),0)" });
    const music = join(root, "background.wav");
    await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-t", "4", music]);
    const delivery = await runEdit(root, { source: mediaPath, project: "fixture", renderFinal: true, music, captions: true });
    const workspace = jobWorkspace(root, "fixture", delivery.job_id);
    const render = await readJson(join(workspace.resolvePath, "render-result.json"));
    assert.equal(render.music_track, "background.wav");
    assert.ok(Math.abs(Math.round(times[0] * 16000) - 16000) <= 1);
    assert.equal(await cueStartMs(workspace), 1000 - cut);
    const preview = await samples(delivery.render_path);
    const previewOnset = activeSample(preview, 0, 1500) / 16;
    const laterOnset = activeSample(preview, 32000 - 16 * cut, 1500) / 16;
    assert.ok(Math.abs(previewOnset - (1000 - cut)) < 1000 / 24, `preview onset: ${previewOnset} ms`);
    assert.ok(Math.abs(laterOnset - (2500 - cut)) < 1000 / 24, `later preview onset: ${laterOnset} ms`);
    const manifest = await readJson(join(workspace.analysisPath, "audio-analysis-manifest.json"));
    assert.equal(manifest.source_sha256, await sha256(mediaPath));
    const job = await readJson(workspace.manifestPath);
    assert.equal(manifest.edit_media_sha256, job.edit_media?.sha256 ?? job.source.sha256);
    assert.equal(manifest.offset_s, 1);
    assert.equal(manifest.applied_pad_samples, 16000);
    const transcript = await readJson(join(workspace.analysisPath, "transcript.normalized.json"));
    assert.equal(transcript.timing_markers[0].start_s, times[0]);
    if (cut) {
      const waveform = await readFile(join(workspace.analysisPath, "audio-cut-reviews", "cut-001.svg"), "utf8");
      const labelX = Number(/<text x="([\d.]+)"[^>]+>Marker\.<\/text>/u.exec(waveform)?.[1]);
      assert.ok(Math.abs(labelX - 1600 * 1000 / 1900) < 1);
    }
    assert.match(await readFile(delivery.fcpxml_path, "utf8"), /fixture\.mov/u);
  });
}

test("two aligned revisions keep the WAV, raw JSON and source time", needsMediaTools, async (t) => {
  const root = await workDirectory(t);
  const times = mockProviders(t);
  const mediaPath = join(root, "fixture.mov");
  await makeSource(mediaPath, { audioStart: 1 });
  let delivery = await runEdit(root, { source: mediaPath, project: "fixture", captions: true });
  const first = await assertAnalysis(jobWorkspace(root, "fixture", delivery.job_id), 1);
  for (let revision = 0; revision < 2; revision += 1) {
    delivery = await runReplan(root, { project: "fixture", job: delivery.job_id });
    const workspace = jobWorkspace(root, "fixture", delivery.job_id);
    const aligned = await assertAnalysis(workspace, 1);
    assert.deepEqual(aligned, first);
    assert.equal(await cueStartMs(workspace), 1000);
    assert.equal((await readJson(workspace.manifestPath)).settings.captions, true);
  }
  assert.deepEqual(times, [1]);
});

test("a changed transcript origin blocks resume and forces a fresh transcription on replan", needsMediaTools, async (t) => {
  const root = await workDirectory(t);
  const times = mockProviders(t);
  const source = join(root, "fixture.mov");
  await makeSource(source, { audioStart: 1 });
  const delivery = await runEdit(root, { source, project: "fixture" });
  const workspace = jobWorkspace(root, "fixture", delivery.job_id);
  const manifestPath = join(workspace.analysisPath, "audio-analysis-manifest.json");
  const manifest = await readJson(manifestPath);
  const job = await readJson(workspace.manifestPath);
  assert.equal(job.audio_analysis_manifest_sha256, await sha256(manifestPath));
  assert.equal(manifest.raw_transcript_origin_s, 0);
  assert.equal(manifest.offset_s, 1);
  await writeJson(manifestPath, { ...manifest, raw_transcript_origin_s: 1 });
  await writeJson(workspace.manifestPath, { ...job, state: "ready_to_publish" });
  const options = { project: "fixture", job: workspace.jobId };
  await assert.rejects(runResume(root, options), /manifest.*replan/iu);
  const revision = await runReplan(root, options);
  await assertAnalysis(jobWorkspace(root, "fixture", revision.job_id), 1);
  assert.deepEqual(times, [1, 1]);
});

async function legacyJob(root, late, mismatched = false) {
  const workspace = jobWorkspace(root, "fixture");
  const mediaPath = join(root, "fixture.mov");
  await makeSource(mediaPath, { audioStart: late ? 1 : 0 });
  const source = await storeSource(workspace, mediaPath);
  const job = {
    schema_version: "1.0", job_id: workspace.jobId, project_id: workspace.projectSlug, source,
    settings: { resolve_mode: "fcpxml", dry_run: false, render_final: false }, state: "delivered",
    delivery: { job_id: workspace.jobId, status: "handoff_ready" },
  };
  await writeJson(workspace.manifestPath, job);
  await writeJson(join(workspace.analysisPath, "media-probe.json"), await probe.probeMedia(mediaPath));
  await writeJson(join(workspace.analysisPath, "transcript.raw.json"), fixtureTranscript(0));
  const wav = join(workspace.analysisPath, "audio.wav");
  await run("ffmpeg", ["-v", "error", "-i", mediaPath, "-vn", ...(mismatched ? ["-af", "volume=0"] : []),
    "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav]);
  return { workspace, job, wav };
}

test("a revision from before manifest pinning must agree with its saved word and event times", needsMediaTools, async (t) => {
  const root = await workDirectory(t);
  const times = mockProviders(t);
  const legacy = await legacyJob(root, true);
  const migrated = await runReplan(root, { project: "fixture", job: legacy.workspace.jobId });
  const workspace = jobWorkspace(root, "fixture", migrated.job_id);
  const options = { project: "fixture", job: workspace.jobId };
  const job = await readJson(workspace.manifestPath);
  delete job.audio_analysis_manifest_sha256;
  await writeJson(workspace.manifestPath, job);
  const valid = await runReplan(root, options);
  await assertAnalysis(jobWorkspace(root, "fixture", valid.job_id), 0);
  assert.deepEqual(times, []);
  const manifestPath = join(workspace.analysisPath, "audio-analysis-manifest.json");
  const manifest = await readJson(manifestPath);
  assert.equal(manifest.raw_transcript_origin_s, 1);
  await writeJson(manifestPath, { ...manifest, raw_transcript_origin_s: 0 });
  const fresh = await runReplan(root, options);
  await assertAnalysis(jobWorkspace(root, "fixture", fresh.job_id), 1);
  assert.deepEqual(times, [1]);
});

for (const late of [false, true]) {
  test(`replan proves and migrates a ${late ? "delayed" : "zero-offset"} legacy WAV only once`, needsMediaTools, async (t) => {
    const root = await workDirectory(t);
    const times = mockProviders(t, { allowSpeech: false });
    const { workspace, job } = await legacyJob(root, late);
    assert.deepEqual(await runResume(root, { project: "fixture", job: job.job_id }), job.delivery);
    let previous = workspace.jobId;
    for (let revision = 0; revision < 2; revision += 1) {
      const result = await runReplan(root, { project: "fixture", job: previous });
      const revised = jobWorkspace(root, "fixture", result.job_id);
      const { manifest } = await assertAnalysis(revised, 0);
      assert.equal(manifest.raw_transcript_origin_s, late ? 1 : 0);
      assert.equal(await cueStartMs(revised), late ? 1000 : 0);
      assert.equal((await readJson(revised.manifestPath)).settings.captions, true);
      assert.deepEqual(await readFile(join(revised.analysisPath, "transcript.raw.json")), await readFile(join(workspace.analysisPath, "transcript.raw.json")));
      previous = result.job_id;
    }
    assert.deepEqual(times, []);
  });
}

test("a mismatched legacy WAV must be retranscribed before a new handoff", needsMediaTools, async (t) => {
  const root = await workDirectory(t);
  mockProviders(t, { allowSpeech: false });
  const { workspace, job } = await legacyJob(root, true, true);
  await assert.rejects(runReplan(root, { project: "fixture", job: workspace.jobId }), /Offline transcriber unavailable/u);
  assert.equal((await readdir(join(workspace.projectPath, ".work"))).length, 2);
  assert.deepEqual(await runResume(root, { project: "fixture", job: workspace.jobId }), job.delivery);
  assert.deepEqual(await readdir(join(workspace.projectPath, "edits")).catch((error) => {
    assert.equal(error.code, "ENOENT");
    return [];
  }), []);
});

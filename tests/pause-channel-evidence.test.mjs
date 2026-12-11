import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createAudioAnalysisManifest } from "../src/lib/audio-alignment.mjs";
import { measurePauseEvidence } from "../src/lib/audio-review.mjs";
import { createFcpXml } from "../src/lib/fcpxml.mjs";
import { runEdit, runResume } from "../src/lib/pipeline.mjs";
import { buildEditPlan, buildObservations, buildPauseCandidates } from "../src/lib/plan.mjs";
import { extractAnalysisAudio, probeAudioAlignment, probeMedia, selectDialogueTrack } from "../src/lib/probe.mjs";
import { run, sha256, writeJson } from "../src/lib/runtime.mjs";
import { jobWorkspace } from "../src/lib/workspace.mjs";
import { normalizeTranscript } from "../src/lib/transcribe.mjs";

const transcript = normalizeTranscript({ words: [
  { type: "word", text: "Before.", start: 0, end: 1 },
  { type: "word", text: "After.", start: 6, end: 7 },
] });

async function fixture(t, { signal = true, selectedOrdinal = 0, delayed = false, channels = 2, sampleRate = 16000, channelSignals } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "pause-channels-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const editPath = join(directory, "source.mov");
  const audioPath = join(directory, "analysis.wav");
  const tone = "0.2*sin(2*PI*440*t)*between(t,2,4)";
  const expressions = (channelSignals ?? Array.from({ length: channels }, (_, index) =>
    !signal || index > 1 ? "0" : `${index ? "-" : ""}${tone}`)).join("|");
  try {
    await run("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "color=size=160x90:rate=25:duration=8",
      ...(delayed ? ["-itsoffset", "1"] : []),
      "-f", "lavfi", "-i", `aevalsrc='${expressions}':s=${sampleRate}:d=7:c=${{ 1: "mono", 2: "stereo", 6: "5.1" }[channels]}`,
      "-f", "lavfi", "-i", "anullsrc=r=16000:cl=stereo:d=8",
      "-map", "0:v", "-map", "1:a", "-map", "2:a",
      "-c:v", "libx264", "-threads", "1", "-c:a", "pcm_s16le", editPath,
    ]);
  } catch (error) {
    if (error.cause?.code !== "ENOENT") throw error;
    t.skip("FFmpeg is required for channel-preserving pause evidence.");
    return;
  }
  const probe = await probeMedia(editPath);
  probe.audio = selectDialogueTrack(probe.audio_streams, selectedOrdinal);
  const alignment = await probeAudioAlignment(editPath, probe.video.stream_index, probe.audio.stream_index);
  const transform = await extractAnalysisAudio(editPath, audioPath, probe.audio.stream_index, alignment);
  const manifest = await createAudioAnalysisManifest(audioPath, { source: {}, editMedia: {}, alignment, transform });
  return { directory, audioPath, manifest, media: { editPath, probe, alignment } };
}

async function observe(t, options) {
  const data = await fixture(t, options);
  if (!data) return;
  const candidates = buildPauseCandidates(transcript);
  const evidence = await measurePauseEvidence(data.audioPath, candidates, data.manifest, data.media);
  const observations = buildObservations(transcript, data.media.probe, evidence);
  const result = buildEditPlan(transcript, observations, data.media.probe, { jobId: "channel-evidence" });
  return { ...data, evidence, observations, result };
}

test("keeps opposite-phase stereo reactions cancelled in the transcription WAV", async (t) => {
  const data = await observe(t);
  if (!data) return;
  const [mono] = await measurePauseEvidence(data.audioPath, buildPauseCandidates(transcript), data.manifest, { probe: { audio: { channels: 1, sample_rate: data.manifest.sample_rate } } });
  assert.equal(mono.clock_verified, true);
  assert.equal(mono.peak_level_dbfs, null, "fixture must cancel in mono");
  const gap = data.observations.observations.find((item) => item.types.includes("pause_candidate"));
  assert.equal(gap.pause_evidence.clock_verified, true);
  assert.deepEqual(gap.protection_reasons, ["audible_activity"]);
  assert.deepEqual(data.result.removedIntervals, []);

  const mockTranscript = join(data.directory, "transcript.json");
  await writeJson(mockTranscript, { words: transcript.words.map((word) => ({
    type: "word", text: word.text, start: word.start_s, end: word.end_s,
  })) });
  const settings = { EDITOR_PROVIDER: "heuristic", WORKSPACE_RIGHTS_ATTESTED: "true" };
  const saved = new Map(Object.keys(settings).map((key) => [key, process.env[key]]));
  let edited;
  try {
    Object.assign(process.env, settings);
    edited = await runEdit(data.directory, {
      source: data.media.editPath, project: "stereo-pause", dryRun: true,
      transcriber: "mock", mockTranscript, resolveMode: "fcpxml",
    });
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const workspace = jobWorkspace(data.directory, "stereo-pause", edited.job_id);
  const savedObservations = JSON.parse(await readFile(join(workspace.analysisPath, "observations.json"), "utf8"));
  const savedGap = savedObservations.observations.find((item) => item.types.includes("pause_candidate"));
  assert.equal(savedGap.pause_evidence.clock_verified, true);
  assert.deepEqual(savedGap.protection_reasons, ["audible_activity"]);
  const editPlan = JSON.parse(await readFile(join(workspace.planPath, "edit-plan.json"), "utf8"));
  const gapFrames = editPlan.segments.reduce((count, segment) => count + Math.max(0,
    Math.min(150, segment.source_end_frame) - Math.max(25, segment.source_start_frame)), 0);
  assert.equal(gapFrames, 125);
});

test("keeps a 10 kHz reaction lost in the 16 kHz transcription WAV", async (t) => {
  const data = await observe(t, { channels: 1, sampleRate: 48000, channelSignals: [
    "0.45*sin(2*PI*10000*t)*pow(sin(PI*(t-2)/2),2)*between(t,2,4)",
  ] });
  if (!data) return;
  assert.equal(data.manifest.sample_rate, 16000);
  const { stderr } = await run("ffmpeg", ["-i", data.audioPath, "-af", "volumedetect", "-f", "null", "-"]);
  const wavPeak = /max_volume: (-?[\d.]+) dB/u.exec(stderr);
  assert.ok(wavPeak && Number(wavPeak[1]) < -60, "the transcription WAV must suppress the 10 kHz signal");
  const gap = data.observations.observations.find((item) => item.types.includes("pause_candidate"));
  assert.equal(gap.pause_evidence.clock_verified, true);
  assert.ok(Math.abs(gap.pause_evidence.peak_level_dbfs + 6.94) < 0.1);
  assert.deepEqual(gap.protection_reasons, ["audible_activity"]);
  assert.deepEqual(data.result.removedIntervals, []);
});

for (const interruptedStage of ["render", "publish"]) {
  test(`rejects a stale dead-air cut after an interrupted ${interruptedStage}`, async (t) => {
    const data = await fixture(t, { channels: 1, sampleRate: 48000, channelSignals: [
      "0.45*sin(2*PI*10000*t)*pow(sin(PI*(t-2)/2),2)*between(t,2,4)",
    ] });
    if (!data) return;
    const environment = { WORKSPACE_RIGHTS_ATTESTED: "true", EDITOR_PROVIDER: "heuristic" };
    for (const [key, value] of Object.entries(environment)) {
      const previous = process.env[key];
      process.env[key] = value;
      t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    }
    const project = "stale-pause";
    const projectPath = join(data.directory, "projects", project);
    const mockTranscript = join(data.directory, "transcript.json");
    await writeJson(mockTranscript, { words: transcript.words.map(({ text, start_s, end_s }) => ({
      type: "word", text, start: start_s, end: end_s,
    })) });
    const music = join(data.directory, "music.wav");
    if (interruptedStage === "render") await writeFile(music, "incomplete music file");
    else await mkdir(join(projectPath, "project.json"), { recursive: true });
    await assert.rejects(runEdit(data.directory, {
      source: data.media.editPath, project, transcriber: "mock", mockTranscript,
      resolveMode: "fcpxml", target: "both", renderFinal: interruptedStage === "render", music,
    }), interruptedStage === "render" ? /Command failed: ffmpeg/u : /EISDIR/u);
    const [jobId] = await readdir(join(projectPath, ".work"));
    const workspace = jobWorkspace(data.directory, project, jobId);
    const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
    const job = await readJson(workspace.manifestPath);
    assert.equal(Boolean(job.delivery), interruptedStage === "publish");
    const probe = await readJson(join(workspace.analysisPath, "media-probe.json"));
    const savedTranscript = await readJson(join(workspace.analysisPath, "transcript.normalized.json"));
    const editorial = await readJson(join(workspace.planPath, "editorial-plan.json"));
    // Reproduce the old low-bandwidth detector's saved assembly without changing its pinned media or analysis.
    const quiet = buildObservations(savedTranscript, probe, buildPauseCandidates(savedTranscript).map((gap) => ({
      ...gap, clock_verified: true, peak_level_dbfs: null, activity_windows: [],
    })));
    const stale = buildEditPlan(savedTranscript, quiet, probe, { jobId }, editorial);
    assert.deepEqual(stale.removedIntervals, [{ start_ms: 1520, end_ms: 5480 }]);
    await writeJson(join(workspace.planPath, "edit-plan.json"), stale.editPlan);
    await writeJson(join(workspace.planPath, "edit-decision-list.json"), stale.decisionList);
    const timeline = join(workspace.outputPath, "resolve", "timeline.fcpxml");
    await writeFile(timeline, createFcpXml(stale.editPlan, probe, {
      hostSourcePath: join(projectPath, job.edit_media.path), projectName: jobId,
    }));
    const savedTimeline = await readFile(timeline, "utf8");
    if (interruptedStage === "render") {
      await run("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=9", music]);
    } else await rmdir(join(projectPath, "project.json"));
    await assert.rejects(runResume(data.directory, { project, job: jobId }), /pause.*1000.*6000.*[Uu]se replan/u);
    const qc = await readJson(join(workspace.jobPath, "validation", "qc-report.json"));
    assert.equal(qc.status, "failed");
    assert.ok(qc.checks.some((check) => check.name === "pause_protection" && check.status === "failed"));
    assert.equal(await readFile(timeline, "utf8"), savedTimeline);
    assert.equal((await readJson(workspace.manifestPath)).state, "failed");
  });
}

test("keeps a full-scale click on the last surround channel and preserves the transcription WAV", async (t) => {
  const data = await observe(t, { channels: 6, channelSignals: ["0", "0", "0", "0", "0", "-eq(n,65537)"] });
  if (!data) return;
  assert.equal(data.media.probe.audio.channels, 6);
  assert.equal(data.evidence[0].clock_verified, true);
  assert.equal(data.evidence[0].peak_level_dbfs, 0);
  assert.deepEqual(data.evidence[0].activity_windows, [{ start_ms: 4080, end_ms: 4100 }]);
  assert.equal(await sha256(data.audioPath), data.manifest.wav_sha256);
  assert.deepEqual(data.result.removedIntervals, []);

  const stereoProbe = { ...data.media.probe, audio: { ...data.media.probe.audio, channels: 2 } };
  const [mismatch] = await measurePauseEvidence(data.audioPath, buildPauseCandidates(transcript), data.manifest,
    { ...data.media, probe: stereoProbe });
  assert.equal(mismatch.clock_verified, false);
});

test("measures sample-exact gap edges between speech and a stereo reaction", async (t) => {
  const signal = "0.5*(eq(n,16016)+eq(n,96002))";
  const data = await fixture(t, { channelSignals: [signal, `-(${signal})`] });
  if (!data) return;
  const gap = { id: "off-grid", start_ms: 1001, end_ms: 6000, start_s: 16017 / 16000, end_s: 96002 / 16000 };
  const [inside, extended] = await measurePauseEvidence(data.audioPath,
    [gap, { ...gap, id: "one-more-sample", end_s: 96003 / 16000 }], data.manifest, data.media);
  assert.equal(inside.clock_verified, true);
  assert.deepEqual(inside.activity_windows, []);
  assert.equal(extended.clock_verified, true);
  assert.deepEqual(extended.activity_windows, [{ start_ms: (16017 + 249 * 320) / 16, end_ms: 96003 / 16 }]);
});
test("still shortens verified true stereo silence", async (t) => {
  const data = await observe(t, { signal: false });
  if (!data) return;
  assert.equal(data.evidence[0].clock_verified, true);
  assert.deepEqual(data.evidence[0].activity_windows, []);
  assert.ok(data.result.removedIntervals.some((range) => range.start_ms > 1000 && range.end_ms < 6000));
});

test("measures only the selected dialogue stream", async (t) => {
  const data = await observe(t, { selectedOrdinal: 1 });
  if (!data) return;
  assert.equal(data.evidence[0].clock_verified, true);
  assert.deepEqual(data.evidence[0].activity_windows, []);
  assert.ok(data.result.removedIntervals.length > 0);
});

test("keeps the channel evidence on the first displayed video frame clock", async (t) => {
  const data = await observe(t, { delayed: true });
  if (!data) return;
  assert.equal(data.evidence[0].clock_verified, true);
  const windows = data.evidence[0].activity_windows;
  assert.ok(windows.length > 0);
  assert.equal(windows[0].start_ms, 3000);
  assert.equal(windows.at(-1).end_ms, 5000);
});

test("protects stereo gaps when extraction or matching timing cannot be verified", async (t) => {
  const data = await fixture(t);
  if (!data) return;
  const candidates = buildPauseCandidates(transcript);
  for (const media of [
    undefined,
    { ...data.media, probe: { ...data.media.probe, audio: { ...data.media.probe.audio, channels: 0 } } },
    { ...data.media, probe: { ...data.media.probe, audio: { ...data.media.probe.audio, channels: 6 } } },
    { ...data.media, editPath: `${data.media.editPath}.missing` },
    { ...data.media, alignment: { ...data.media.alignment, audio_stream_index: 2 } },
    { ...data.media, alignment: { ...data.media.alignment, video_start: { pts: "1", time_base: "1/25" } } },
  ]) {
    const [evidence] = await measurePauseEvidence(data.audioPath, candidates, data.manifest, media);
    assert.equal(evidence.clock_verified, false);
    assert.deepEqual(evidence.activity_windows, []);
  }
});

test("protects gaps when the channel extraction sample count disagrees with the verified WAV", async (t) => {
  const data = await fixture(t);
  if (!data) return;
  const picture_duration = { pts: "1", time_base: "1/25" };
  const [evidence] = await measurePauseEvidence(data.audioPath, buildPauseCandidates(transcript),
    { ...data.manifest, picture_duration },
    { ...data.media, alignment: { ...data.media.alignment, picture_duration } });
  assert.equal(evidence.clock_verified, false);
});

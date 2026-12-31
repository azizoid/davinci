import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import * as audioReview from "../src/lib/audio-review.mjs";
import * as deliveryChecks from "../src/lib/delivery-checks.mjs";
import { buildEditorialView } from "../src/lib/editor.mjs";
import { runEdit, runReplan, runResume } from "../src/lib/pipeline.mjs";
import { run, sha256, writeJson } from "../src/lib/runtime.mjs";
import { jobWorkspace } from "../src/lib/workspace.mjs";
import * as plan from "../src/lib/plan.mjs";
import { normalizeTranscript } from "../src/lib/transcribe.mjs";
import { makeVerifiedJob, verifiedJobOptions } from "./verified-job-fixture.mjs";

const sampleRate = 16_000;
const probe = {
  format: { duration_s: 9 },
  video: { fps: 25, fps_expression: "25/1", frames: 225 },
  audio: { sample_rate: 48_000 },
};
const fractionalProbe = {
  ...probe,
  video: { fps: 30000 / 1001, fps_expression: "30000/1001", frames: 270 },
};
const identifiers = { jobId: "pause-test" };
const laugh = { type: "audio_event", text: "(laughter)", start: 1, end: 6 };
const reviewedReaction = { start_ms: 1000, end_ms: 6000, reason: "Check the reaction." };

function transcriptWith(...markers) {
  return normalizeTranscript({ words: [
    { type: "word", text: "Before.", start: 0, end: 1 },
    ...markers,
    { type: "word", text: "After", start: 6, end: 7 },
    { type: "word", text: "that.", start: 7.26, end: 8.6 },
  ] });
}

function editorial(overrides) {
  return {
    keep_ranges: [{ start_ms: 0, end_ms: 9000 }],
    remove_ranges: [], review_ranges: [], ...overrides,
  };
}

async function wavFixture(t, { signalStart = 0, signalEnd = 0, amplitude = 0, trimBytes = 0, sampleCount = 9 * sampleRate } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "pause-pcm-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const data = Buffer.alloc(44 + sampleCount * 2);
  data.write("RIFF", 0);
  data.writeUInt32LE(data.length - 8, 4);
  data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(sampleRate, 24);
  data.writeUInt32LE(sampleRate * 2, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write("data", 36);
  data.writeUInt32LE(sampleCount * 2, 40);
  for (let frame = Math.round(signalStart * sampleRate); frame < Math.round(signalEnd * sampleRate); frame += 1) {
    data.writeInt16LE(frame % 2 ? amplitude : -amplitude, 44 + frame * 2);
  }
  const path = join(directory, "audio.wav");
  await writeFile(path, data.subarray(0, data.length - trimBytes));
  return { path, alignment: { analysis_origin_s: 0, pcm_format: "pcm_s16le", channels: 1, sample_rate: sampleRate, sample_count: sampleCount, mapping: { source_time: "first_displayed_video_frame" } } };
}

async function observe(t, { fixture, markers = [], clock = true, mediaProbe = probe } = {}) {
  const transcript = transcriptWith(...markers);
  const audio = await wavFixture(t, fixture);
  const gaps = plan.buildPauseCandidates(transcript);
  const evidence = await audioReview.measurePauseEvidence(audio.path, gaps, clock ? audio.alignment : undefined, { probe: { audio: { channels: 1, sample_rate: sampleRate } } });
  return { transcript, observations: plan.buildObservations(transcript, mediaProbe, evidence) };
}

function framesIn(segments, from, to) {
  return new Set(segments.flatMap((segment) => {
    const start = Math.max(from, segment.source_start_frame);
    const end = Math.min(to, segment.source_end_frame);
    return Array.from({ length: Math.max(0, end - start) }, (_, index) => start + index);
  }));
}

for (const [label, fixture, markers, clock, reason] of [
  ["a tagged laugh over quiet PCM", {}, [laugh], true, "audio_event"],
  ["an untagged tone", { signalStart: 2, signalEnd: 4, amplitude: 200 }, [], true, "audible_activity"],
  ["an untagged transient in a long speech gap", { signalStart: 3.175, signalEnd: 3.18, amplitude: 500 }, [], true, "audible_activity"],
  ["a gap with an unverified audio clock", {}, [], false, "unknown_audio"],
  ["a gap with truncated PCM", { trimBytes: 2 }, [], true, "unknown_audio"],
  ["a gap without enough PCM", { sampleCount: 5 * sampleRate }, [], true, "unknown_audio"],
]) {
  test(`keeps ${label}`, async (t) => {
    const { transcript, observations } = await observe(t, { fixture, markers, clock });
    const result = plan.buildEditPlan(transcript, observations, probe, identifiers);
    const decisions = result.decisionList.decisions;
    assert.equal(decisions.some((d) => d.reason_code === "excessive_dead_air"), false);
    assert.equal(framesIn(result.editPlan.segments, 25, 150).size, 125);
    const longGap = observations.observations.find((item) => item.types.includes("pause_candidate") && item.start_ms === 1000);
    assert.ok(longGap);
    assert.ok(longGap.protection_reasons.includes(reason));
    if (reason === "audible_activity") assert.ok(longGap.pause_evidence.activity_windows.length > 0);
  });
}

test("shortens the verified long quiet gap and retains the cadence margins", async (t) => {
  const spacing = { type: "spacing", text: " ", start: 1, end: 6 };
  const { transcript, observations } = await observe(t, { markers: [spacing] });
  const result = plan.buildEditPlan(transcript, observations, probe, identifiers);
  const decisions = result.decisionList.decisions.filter((item) => item.reason_code === "excessive_dead_air");
  assert.equal(decisions.length, 1);
  assert.deepEqual(result.removedIntervals, [{ start_ms: 1520, end_ms: 5480 }]);
  assert.equal(framesIn(result.editPlan.segments, 175, 182).size, 7);
  const [cut] = decisions;
  assert.deepEqual([cut.start_ms, cut.end_ms], [1520, 5480]);
});

test("requires a peak above the activity threshold in the final partial window", async (t) => {
  const candidates = [{ id: "pause-test", start_ms: 1000, end_ms: 1041 }];
  for (const [amplitude, count] of [[32, 0], [33, 1]]) {
    const { path, alignment } = await wavFixture(t, { signalStart: 1.0405, signalEnd: 1.041, amplitude });
    const [measurement] = await audioReview.measurePauseEvidence(path, candidates, alignment, { probe: { audio: { channels: 1, sample_rate: sampleRate } } });
    assert.ok(measurement);
    assert.equal(measurement.activity_windows.length, count);
    if (count) assert.deepEqual(measurement.activity_windows[0], { start_ms: 1040, end_ms: 1041 });
  }
});

test("keeps an evidence ID and the original event label between phrases", async (t) => {
  const { transcript, observations } = await observe(t, { markers: [laugh] });
  const event = observations.observations.find((item) => item.types.includes("audio_event"));
  const candidate = observations.observations.find((item) => item.types.includes("pause_candidate"));
  assert.ok(event);
  assert.equal(event.text, "(laughter)");
  assert.ok(candidate.evidence.includes(event.id));
  assert.match(buildEditorialView(transcript, observations).markdown, /\[1000-6000\].*\(laughter\)/u);
});

for (const [name, markers] of [["review alone", []], ["review and a tagged laugh", [laugh]]]) {
  test(`preserves all 125 reviewed frames with ${name}`, async (t) => {
    const { transcript, observations } = await observe(t, { markers });
    const result = plan.buildEditPlan(transcript, observations, probe, identifiers, editorial({ review_ranges: [reviewedReaction] }));
    const keptFramesInReview = framesIn(result.editPlan.segments, 25, 150);
    assert.equal(keptFramesInReview.size, 125);
    assert.deepEqual(result.removedIntervals, []);
    assert.doesNotThrow(() => deliveryChecks.verifyReviewCoverage(result.editPlan, [reviewedReaction], probe));
  });
}

test("shortens a cut straddling a review and records only effective removal ranges", async (t) => {
  const { transcript, observations } = await observe(t);
  const result = plan.buildEditPlan(transcript, observations, probe, identifiers, editorial({
    remove_ranges: [{ start_ms: 1200, end_ms: 5200, reason: "Shorten the gap." }],
    review_ranges: [{ start_ms: 2800, end_ms: 4400, reason: "Listen here." }],
  }));
  assert.equal(framesIn(result.editPlan.segments, 70, 110).size, 40);
  assert.equal(framesIn(result.editPlan.segments, 31, 69).size, 0);
  const cuts = result.decisionList.decisions.filter((item) => item.action === "remove");
  assert.ok(cuts.some((cut) => cut.proposal?.start_ms === 1200 && cut.proposal.end_ms === 5200));
  assert.ok(cuts.some((cut) => cut.adjustment_reasons?.includes("review_protection")));
  for (const cut of cuts) assert.equal(framesIn(result.editPlan.segments, cut.start_frame, cut.end_frame).size, 0);
});

test("restores reviewed frames outside the keep list and merges overlapping reviews", async (t) => {
  const { transcript, observations } = await observe(t);
  const reviews = [
    { start_ms: 1000, end_ms: 4400, reason: "Check the beginning." },
    { start_ms: 3200, end_ms: 6000, reason: "Check the ending." },
  ];
  const result = plan.buildEditPlan(transcript, observations, probe, identifiers, editorial({
    keep_ranges: [{ start_ms: 0, end_ms: 1000 }, { start_ms: 6000, end_ms: 9000 }], review_ranges: reviews,
  }));
  assert.equal(framesIn(result.editPlan.segments, 25, 150).size, 125);
  assert.deepEqual(result.removedIntervals, []);
  assert.doesNotThrow(() => deliveryChecks.verifyReviewCoverage(result.editPlan, reviews, probe));
});

test("rounds review protection outward before removing frames at 30000/1001", async (t) => {
  const { transcript, observations } = await observe(t, { mediaProbe: fractionalProbe });
  const reviews = [{ start_ms: 2690, end_ms: 2770, reason: "Listen here." }];
  const result = plan.buildEditPlan(transcript, observations, fractionalProbe, identifiers, editorial({
    remove_ranges: [{ start_ms: 1800, end_ms: 2689, reason: "Trim before the review." }], review_ranges: reviews,
  }));
  assert.equal(framesIn(result.editPlan.segments, 80, 84).size, 4);
  assert.doesNotThrow(() => deliveryChecks.verifyReviewCoverage(result.editPlan, reviews, fractionalProbe));
  const unsafe = { ...result.editPlan, segments: [{ source_start_frame: 0, source_end_frame: 80 }, { source_start_frame: 81, source_end_frame: 270 }] };
  assert.throws(() => deliveryChecks.verifyReviewCoverage(unsafe, reviews, fractionalProbe), /2690.*2770.*80/u);
});


test("refuses an unsafe saved assembly on unfinished resume", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pause-resume-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = jobWorkspace(root, "demo", "unsafe-assembly");
  const source = join(workspace.projectPath, "raw", "source.mov");
  await mkdir(join(workspace.projectPath, "raw"), { recursive: true });
  await writeFile(source, "Pinned media fixture");
  await writeJson(workspace.manifestPath, {
    schema_version: "1.0", job_id: workspace.jobId, project_id: "demo", state: "planned",
    source: { path: "raw/source.mov", sha256: await sha256(source) },
    settings: { resolve_mode: "fcpxml", dry_run: true },
  });
  await writeJson(join(workspace.analysisPath, "transcript.normalized.json"), transcriptWith(laugh));
  await writeJson(join(workspace.analysisPath, "media-probe.json"), probe);
  await writeJson(join(workspace.planPath, "editorial-plan.json"), editorial({ review_ranges: [reviewedReaction] }));
  await writeJson(join(workspace.planPath, "edit-plan.json"), {
    schema_version: "1.1", plan_id: workspace.jobId, source_timebase: "25/1", timeline_timebase: "25/1",
    chapters: [],
    segments: [
      { source_start_frame: 0, source_end_frame: 37, timeline_start_frame: 0, framing: { scale: 1 } },
      { source_start_frame: 138, source_end_frame: 225, timeline_start_frame: 37, framing: { scale: 1 } },
    ],
  });
  await assert.rejects(runResume(root, { project: "demo", job: workspace.jobId }), /1000.*6000.*[Uu]se replan/u);
  const report = JSON.parse(await readFile(join(workspace.jobPath, "validation", "qc-report.json"), "utf8"));
  assert.ok(report.checks.some((check) => check.name === "review_coverage" && check.status === "failed"));
  await assert.rejects(readFile(join(workspace.outputPath, "resolve", "timeline.fcpxml")), { code: "ENOENT" });
});


test("does not clip adjacent speech when an explicit range straddles a review", async (t) => {
  const { transcript, observations } = await observe(t);
  const result = plan.buildEditPlan(transcript, observations, probe, identifiers, editorial({
    remove_ranges: [{ start_ms: 500, end_ms: 6500, reason: "Trim around the reaction." }],
    review_ranges: [reviewedReaction],
  }));
  assert.equal(framesIn(result.editPlan.segments, 0, 175).size, 175);
  assert.deepEqual(result.removedIntervals, []);
  assert.ok(result.decisionList.skipped_removals.some((entry) => entry.adjustment_reasons.includes("word_boundary")));
});

test("saved pause checks retain authorized editorial removals and omissions", async (t) => {
  const { transcript, observations } = await observe(t, { fixture: { signalStart: 2, signalEnd: 4, amplitude: 200 } });
  for (const choices of [
    { remove_ranges: [{ start_ms: 1520, end_ms: 5480, reason: "Remove the reaction." }] },
    { keep_ranges: [{ start_ms: 0, end_ms: 1520 }, { start_ms: 5480, end_ms: 9000 }] },
  ]) {
    const savedEditorial = editorial(choices);
    const explicit = plan.buildEditPlan(transcript, observations, probe, identifiers, savedEditorial).editPlan;
    assert.equal(framesIn(explicit.segments, 38, 137).size, 0);
    assert.doesNotThrow(() => deliveryChecks.verifySavedPauseProtection(explicit, { transcript, observations, probe }, savedEditorial));
  }
});

test("saved pause checks protect gaps when current audio evidence is unknown", async (t) => {
  const { transcript, observations } = await observe(t, { clock: false });
  const safe = plan.buildEditPlan(transcript, observations, probe, identifiers, editorial()).editPlan;
  const stale = { ...safe, segments: [
    { source_start_frame: 0, source_end_frame: 38 },
    { source_start_frame: 137, source_end_frame: 225 },
  ] };
  const analysis = { transcript, observations, probe };
  assert.throws(() => deliveryChecks.verifySavedPauseProtection(stale, analysis, editorial()), /pause.*1000.*6000.*[Uu]se replan/u);
  assert.doesNotThrow(() => deliveryChecks.verifySavedPauseProtection(safe, analysis, editorial()));
});


test("replan replaces stale gap evidence using the aligned saved WAV", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pause-replan-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settings = { EDITOR_PROVIDER: "heuristic", WORKSPACE_RIGHTS_ATTESTED: "true" };
  for (const [key, value] of Object.entries(settings)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const audio = await wavFixture(t, { signalStart: 3.175, signalEnd: 3.18, amplitude: 500 });
  const source = join(root, "recording.mov");
  try {
    await run("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "color=size=160x90:rate=25:duration=9", "-i", audio.path,
      "-c:v", "libx264", "-threads", "1", "-c:a", "pcm_s16le", source,
    ]);
  } catch (error) {
    if (error.cause?.code !== "ENOENT") throw error;
    t.skip("FFmpeg is required for the saved WAV revision fixture.");
    return;
  }
  const transcript = join(root, "transcript.json");
  await writeJson(transcript, { words: transcriptWith().words.map((word) => ({
    type: "word", text: word.text, start: word.start_s, end: word.end_s,
  })) });
  const first = await runEdit(root, { source, project: "revision", dryRun: true, transcriber: "mock", mockTranscript: transcript });
  const previous = jobWorkspace(root, "revision", first.job_id);
  await writeJson(join(previous.analysisPath, "observations.json"), {
    observations: [{ id: "old-gap", start_ms: 1000, end_ms: 6000, types: ["silence"], evidence: [] }],
  });
  const revised = await runReplan(root, { project: "revision", job: first.job_id });
  const revision = jobWorkspace(root, "revision", revised.job_id);
  const saved = (path, name) => readFile(join(path, name), "utf8").then(JSON.parse);
  const observations = await saved(revision.analysisPath, "observations.json");
  const gap = observations.observations.find((item) => item.types.includes("pause_candidate") && item.start_ms === 1000);
  assert.equal(gap.pause_evidence.clock_verified, true);
  assert.deepEqual(gap.protection_reasons, ["audible_activity"]);
  assert.match(await readFile(join(revision.analysisPath, "editorial-view.md"), "utf8"), /audible_activity/u);
  const edit = await saved(revision.planPath, "edit-plan.json");
  assert.equal(framesIn(edit.segments, 25, 150).size, 125);
  assert.equal(await sha256(join(revision.analysisPath, "audio.wav")), await sha256(join(previous.analysisPath, "audio.wav")));
});

test("keeps passed QC when resuming an interrupted publish", verifiedJobOptions, async (t) => {
  const { root, workspace } = await makeVerifiedJob(t, {
    project: "demo", words: transcriptWith().words, rate: "25", frames: 225, duration: 9,
  });
  const phrase_ids = ["phrase-000001", "phrase-000002"];
  await writeJson(join(workspace.planPath, "editorial-plan.json"), editorial({
    keep_ranges: [{ start_ms: 0, end_ms: 9000, phrase_ids }],
    review_ranges: [{ ...reviewedReaction, phrase_ids }],
  }));

  const job = JSON.parse(await readFile(workspace.manifestPath, "utf8"));
  job.settings.dry_run = true;
  await writeJson(workspace.manifestPath, job);
  const resume = () => runResume(root, { project: "demo", job: workspace.jobId });
  const delivery = await resume();
  const reportPath = join(workspace.jobPath, "validation", "qc-report.json");
  const qc = JSON.parse(await readFile(reportPath, "utf8"));
  assert.equal(qc.status, "passed");

  const interrupted = JSON.parse(await readFile(workspace.manifestPath, "utf8"));
  await writeJson(workspace.manifestPath, { ...interrupted, state: "ready_to_publish" });
  assert.deepEqual(await resume(), delivery);
  const resumedQc = JSON.parse(await readFile(reportPath, "utf8"));
  const pauseCheck = resumedQc.checks.find((check) => check.name === "pause_protection");
  assert.equal(pauseCheck?.status, "passed");
  assert.deepEqual({ ...resumedQc, checks: resumedQc.checks.filter((check) => check !== pauseCheck) }, qc);
});

test("speaker changes protect turns in both pacing modes and prevent false repetitions", () => {
  const transcript = transcriptWith();
  const [before, after] = transcript.words;
  before.speaker_id = "one";
  after.speaker_id = "two";
  after.text = before.text;
  const evidence = plan.buildPauseCandidates(transcript).map((gap) => ({ ...gap, clock_verified: true, activity_windows: [] }));
  const observations = plan.buildObservations(transcript, probe, evidence);
  assert.match(buildEditorialView(transcript, observations).markdown, /speaker_handoff/);
  assert.ok(!observations.observations.some((item) => item.types.includes("repetition")));
  for (const pacing of ["natural", "tight"]) {
    const result = plan.buildEditPlan(transcript, observations, probe, { ...identifiers, pacing }, editorial());
    assert.deepEqual(result.removedIntervals, []);
  }
  delete after.speaker_id;
  const fallback = plan.buildObservations(transcript, probe, evidence);
  assert.equal(plan.buildEditPlan(transcript, fallback, probe, identifiers, editorial()).removedIntervals.length, 1);
});

test("protected beats survive pacing without a meaning review", async (t) => {
  const { transcript, observations } = await observe(t, {});
  const result = plan.buildEditPlan(transcript, observations, probe, identifiers, editorial({ protected_ranges: [reviewedReaction] }));
  assert.deepEqual(result.removedIntervals, []);
  assert.deepEqual(result.editPlan.review_ranges, []);
  assert.deepEqual(result.editPlan.protected_ranges, [reviewedReaction]);
});

test("ambiguous edits stay private even when resuming an interrupted publish", verifiedJobOptions, async (t) => {
  const { root, workspace } = await makeVerifiedJob(t, {
    project: "demo", words: transcriptWith().words, rate: "25", frames: 225, duration: 9,
  });
  const phrase_ids = ["phrase-000001", "phrase-000002"];
  await writeJson(join(workspace.planPath, "editorial-plan.json"), editorial({
    keep_ranges: [{ start_ms: 0, end_ms: 9000, phrase_ids }],
    review_ranges: [{ ...reviewedReaction, phrase_ids }],
  }));
  const job = JSON.parse(await readFile(workspace.manifestPath, "utf8"));
  job.settings.render_final = true;
  job.settings.resolve_mode = "bridge";
  await writeJson(workspace.manifestPath, job);
  const resume = () => runResume(root, { project: "demo", job: workspace.jobId });
  const draft = await resume();
  assert.equal(draft.status, "review_required");
  const { findings } = JSON.parse(await readFile(join(draft.draft_path, "review.json"), "utf8"));
  assert.equal(findings[0].kind, "meaning_uncertain");
  assert.ok(findings[0].output_frames[1] > findings[0].output_frames[0]);
  assert.equal(draft.draft_path, join(workspace.jobPath, "review-draft"));
  assert.match(await readFile(join(draft.draft_path, "resolve/timeline.fcpxml"), "utf8"), /REVIEW DRAFT/);
  // Legacy jobs wrote the public inventory and media before ready_to_publish.
  const delivery = { job_id: job.job_id, status: "preview_verified", outputs: ["final.mp4"] };
  await writeJson(join(workspace.outputPath, "delivery.json"), delivery);
  await writeFile(join(workspace.outputPath, "final.mp4"), "prior render");
  await writeJson(join(workspace.projectPath, "project.json"), { latest_job_id: job.job_id, latest_edit_path: workspace.editPath });
  await writeJson(workspace.manifestPath, { ...job, state: "ready_to_publish", delivery });
  assert.deepEqual(await resume(), draft);
  const saved = JSON.parse(await readFile(workspace.manifestPath));
  assert.equal(saved.state, "review_required");
  assert.equal(saved.delivery, undefined);
  const archive = join(workspace.jobPath, "withdrawn-output");
  assert.equal(await readFile(join(archive, "final.mp4"), "utf8"), "prior render");
  assert.deepEqual(JSON.parse(await readFile(join(archive, "previous-delivery.json"))), delivery);
  await assert.rejects(readFile(join(archive, "delivery.json")), { code: "ENOENT" });
  await assert.rejects(readFile(join(workspace.projectPath, "project.json")), { code: "ENOENT" });
  await assert.rejects(readFile(join(workspace.outputPath, "delivery.json")), { code: "ENOENT" });
  await assert.rejects(readFile(join(workspace.outputPath, "final.mp4")), { code: "ENOENT" });

  // A retry must leave another job's publication and the archived files intact.
  const published = { latest_job_id: "another-job", latest_edit_path: "edits/another-job" };
  await writeJson(join(workspace.projectPath, "project.json"), published);
  assert.deepEqual(await resume(), draft);
  assert.deepEqual(JSON.parse(await readFile(join(workspace.projectPath, "project.json"))), published);
  assert.equal(await readFile(join(archive, "final.mp4"), "utf8"), "prior render");
});

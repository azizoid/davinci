import { test } from "node:test";
import assert from "node:assert/strict";
import { buildEditPlan, buildObservations, buildPauseCandidates, buildSrt } from "../src/lib/plan.mjs";
import { verifyEditPlan, verifySavedPauseProtection } from "../src/lib/delivery-checks.mjs";

const probe = {
  format: { duration_s: 9 }, video: { fps: 30000 / 1001, fps_expression: "30000/1001", frames: 270 },
  audio: { sample_rate: 48000 },
};
function compile({ pacing = "tight", verified = true, events = [], review = [], activity, peak } = {}) {
  const transcript = {
    words: ["one", "two,", "three!", "four", "five"].map((text, i) => ({
      id: String(i), text, start_s: i + 0.1, end_s: i === 3 ? 3.8 : i + 0.4,
    })),
    timing_markers: events,
  };
  const observations = buildObservations(transcript, probe, buildPauseCandidates(transcript).map((gap) => ({
    ...gap, clock_verified: verified, activity_windows: activity ? [activity] : [], activity_levels: peak == null ? [] : [{ peak_dbfs: peak, rms_dbfs: peak - 3 }],
  })));
  const editorial = { keep_ranges: [{ start_ms: 0, end_ms: 9000 }], review_ranges: review, chapters: [{ start_ms: 2100, title: "Test" }] };
  const result = buildEditPlan(transcript, observations, probe, { jobId: "test", pacing }, editorial);
  return { ...result, transcript, observations, probe, editorial };
}

test("tight pacing preserves every word, punctuation spacing, chapter position and shot framing at fractional rates", () => {
  const result = compile();
  const { editPlan, transcript, editorial } = result;
  const cuts = result.decisionList.decisions.filter((d) => d.reason_code === "tighten_pause");
  assert.equal(cuts.length, 3);
  assert.deepEqual(result.keptWords, transcript.words);
  assert.deepEqual(editPlan.segments.map((s) => s.framing.scale), [1, 1, 1, 1]);
  for (const [i, goal] of [0.245, 0.30, 0.38].entries()) {
    const actual = 0.7 - (cuts[i].end_frame - cuts[i].start_frame) / probe.video.fps;
    assert.ok(Math.abs(actual - goal) < 1 / probe.video.fps);
  }
  assert.equal(editPlan.chapters[0].source_frame, Math.floor(2.1 * probe.video.fps));
  assert.equal(editPlan.chapters[0].segment_index, 2);
  assert.ok(buildSrt(transcript, editPlan, probe).includes("one two, three!"));
  verifyEditPlan(editPlan, probe, null, transcript);
  verifySavedPauseProtection(editPlan, result, editorial, "tight");
  assert.throws(() => verifySavedPauseProtection(editPlan, compile({ verified: false }), editorial, "tight"), /protected pause/);
  assert.equal(compile({ pacing: "natural" }).editPlan.segments.length, 1);
});

test("unknown audio, marked events, reviews and transients block cuts, including on resume", () => {
  assert.equal(compile({ verified: false }).removedIntervals.length, 0);
  assert.equal(compile({ events: [{ type: "audio_event", start_s: 0.65, end_s: 0.7 }] }).removedIntervals.length, 2);
  assert.equal(compile({ review: [{ start_ms: 580, end_ms: 590 }] }).removedIntervals.length, 2);
  const activity = { start_ms: 730, end_ms: 750 };
  assert.equal(compile({ activity }).removedIntervals.length, 2);
  assert.equal(compile({ activity, peak: -40 }).removedIntervals.length, 2);
  assert.equal(compile({ activity, peak: -56 }).removedIntervals.length, 3);
});

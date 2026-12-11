import test from "node:test";
import assert from "node:assert/strict";

import { buildEditPlan, buildObservations, buildPauseCandidates, buildSrt, upgradeEditPlan } from "../src/lib/plan.mjs";
import { createFcpXml } from "../src/lib/fcpxml.mjs";
import { buildEditorialView, createEditorialPlan } from "../src/lib/editor.mjs";
import { createResolveRequest } from "../src/lib/resolve-client.mjs";

const probe = {
  format: { duration_s: 8 },
  video: { fps: 30, fps_expression: "30/1" },
  audio: { sample_rate: 48000 },
};

const transcript = {
  schema_version: "1.0",
  words: [
    { id: "word-1", text: "Today", start_s: 0.1, end_s: 0.5, confidence: 0.99 },
    { id: "word-2", text: "um", start_s: 0.6, end_s: 0.8, confidence: 0.99 },
    { id: "word-3", text: "we", start_s: 0.9, end_s: 1.1, confidence: 0.99 },
    { id: "word-4", text: "start", start_s: 2.5, end_s: 2.9, confidence: 0.99 },
  ],
};

function verifiedQuietObservations(transcript, mediaProbe = probe) {
  const measures = buildPauseCandidates(transcript).map((gap) => ({
    ...gap, clock_verified: true, peak_level_dbfs: null, activity_windows: [],
  }));
  return buildObservations(transcript, mediaProbe, measures);
}

test("observations mark fillers and measured silence", () => {
  const observations = verifiedQuietObservations(transcript);
  assert.ok(observations.observations.some((item) => item.types.includes("filler")));
  assert.ok(observations.observations.some((item) => item.types.includes("silence")));
});

test("edit plan removes clear pauses and keeps source-grounded segments", () => {
  const observations = buildObservations(transcript, probe);
  const plan = buildEditPlan(transcript, observations, probe, {
    jobId: "job-001",
    projectPath: "/workspace/projects/test",
    sourcePath: "/workspace/projects/test/raw/source.mov",
    projectName: "AI Edit - test - job-001",
  });
  assert.ok(plan.decisionList.decisions.some((item) => item.action === "remove"));
  assert.ok(plan.editPlan.segments.length > 0);
  assert.match(buildSrt(transcript, plan.editPlan, probe), /Today/);
  assert.doesNotMatch(buildSrt(transcript, plan.editPlan, probe), /um/);
});

test("filler vocalizations do not create automatic jump cuts", () => {
  const vocalTranscript = {
    schema_version: "1.0",
    words: [
      { id: "word-1", text: "Agh", start_s: 0.1, end_s: 0.45, confidence: 0.99 },
      { id: "word-2", text: "this", start_s: 0.6, end_s: 0.9, confidence: 0.99 },
      { id: "word-3", text: "matters", start_s: 1, end_s: 1.4, confidence: 0.99 },
    ],
  };
  const observations = buildObservations(vocalTranscript, probe);
  const plan = buildEditPlan(vocalTranscript, observations, probe, {
    jobId: "job-vocalization",
    projectPath: "/workspace/projects/test",
    sourcePath: "/workspace/projects/test/raw/source.mov",
    projectName: "AI Edit - vocalization",
  });
  assert.ok(observations.observations.some((item) => item.text === "Agh" && item.types.includes("filler")));
  assert.doesNotMatch(JSON.stringify(plan.decisionList.decisions), /non_semantic_filler/u);
  assert.equal(plan.editPlan.segments.length, 1);
  assert.match(buildSrt(vocalTranscript, plan.editPlan, probe), /Agh this matters/u);
});

test("a removable uh also removes its preceding search pause", () => {
  const hesitationTranscript = {
    schema_version: "1.0",
    words: [
      { id: "word-1", text: "Before", start_s: 0.1, end_s: 0.4, confidence: 0.99 },
      { id: "word-2", text: "uh", start_s: 1, end_s: 1.2, confidence: 0.99 },
      { id: "word-3", text: "after", start_s: 1.3, end_s: 1.7, confidence: 0.99 },
    ],
  };
  const observations = verifiedQuietObservations(hesitationTranscript);
  const plan = buildEditPlan(hesitationTranscript, observations, probe, {
    jobId: "job-hesitation",
    projectPath: "/workspace/projects/test",
    sourcePath: "/workspace/projects/test/raw/source.mov",
    projectName: "AI Edit - hesitation",
  });
  const fillerDecision = plan.decisionList.decisions.find((item) => item.reason_code === "non_semantic_filler");
  assert.deepEqual(fillerDecision && { start_ms: fillerDecision.start_ms, end_ms: fillerDecision.end_ms }, { start_ms: 900, end_ms: 1200 });
});

test("filler removals expand to complete source frames", () => {
  const frameProbe = {
    format: { duration_s: 8 },
    video: { fps: 30, fps_expression: "30/1" },
    audio: { sample_rate: 48000 },
  };
  const frameTranscript = {
    schema_version: "1.0",
    words: [
      { id: "word-1", text: "Before", start_s: 0.1, end_s: 0.41, confidence: 0.99 },
      { id: "word-2", text: "uh", start_s: 1.01, end_s: 1.11, confidence: 0.99 },
      { id: "word-3", text: "after", start_s: 1.2, end_s: 1.7, confidence: 0.99 },
    ],
  };
  const observations = verifiedQuietObservations(frameTranscript, frameProbe);
  const plan = buildEditPlan(frameTranscript, observations, frameProbe, {
    jobId: "job-frame-safe",
    projectPath: "/workspace/projects/test",
    sourcePath: "/workspace/projects/test/raw/source.mov",
    projectName: "AI Edit - frame-safe",
  });
  assert.equal(plan.editPlan.segments[0].source_end_frame, 27);
  assert.equal(plan.editPlan.segments[1].source_start_frame, 34);
});

test("editorial view groups complete phrases on silence boundaries", () => {
  const phraseTranscript = {
    schema_version: "1.0",
    words: [
      { id: "word-1", text: "So,", start_s: 0.1, end_s: 0.2, confidence: 0.99 },
      { id: "word-2", text: "and", start_s: 0.3, end_s: 0.4, confidence: 0.99 },
      { id: "word-3", text: "during", start_s: 0.5, end_s: 0.7, confidence: 0.99 },
      { id: "word-4", text: "the", start_s: 0.71, end_s: 0.8, confidence: 0.99 },
      { id: "word-5", text: "his-", start_s: 0.81, end_s: 0.9, confidence: 0.99 },
      { id: "word-6", text: "th-", start_s: 0.91, end_s: 1, confidence: 0.99 },
      { id: "word-7", text: "during", start_s: 1.01, end_s: 1.2, confidence: 0.99 },
      { id: "word-8", text: "the", start_s: 1.21, end_s: 1.3, confidence: 0.99 },
      { id: "word-9", text: "show.", start_s: 1.31, end_s: 1.5, confidence: 0.99 },
      { id: "word-10", text: "Next.", start_s: 2.1, end_s: 2.3, confidence: 0.99 },
    ],
  };
  const observations = buildObservations(phraseTranscript, probe);
  const view = buildEditorialView(phraseTranscript, observations);
  assert.equal(view.phrases.length, 2);
  assert.match(view.phrases[0].text, /So, and during the his- th- during the show\./u);
});

test("FCPXML uses host media paths and frame-accurate clips", () => {
  const observations = buildObservations(transcript, probe);
  const plan = buildEditPlan(transcript, observations, probe, {
    jobId: "job-001",
    projectPath: "/workspace/projects/test",
    sourcePath: "/workspace/projects/test/raw/source.mov",
    fcpxmlPath: "/workspace/projects/test/.work/job-001/resolve/timeline.fcpxml",
    projectName: "AI Edit - test",
  });
  const xml = createFcpXml(plan.editPlan, probe, {
    hostSourcePath: "/Users/test/projects/test/raw/source.mov",
    projectName: "AI Edit - test",
  });
  assert.match(xml, /version="1\.10"/u);
  assert.match(xml, /<media-rep kind="original-media" src="file:\/\/\/Users\/test\/projects\/test\/raw\/source\.mov"/u);
  assert.match(xml, /<asset-clip /u);
  assert.match(xml, /frameDuration="1\/30s"/u);
});

test("FCPXML and the bridge use the same saved framing at a fractional rate", () => {
  const cropPlan = upgradeEditPlan({
    schema_version: "1.0",
    timeline_timebase: "30000/1001",
    segments: [
      { timeline_start_frame: 0, source_start_frame: 0, source_end_frame: 120 },
      { timeline_start_frame: 120, source_start_frame: 120, source_end_frame: 240 },
      { timeline_start_frame: 240, source_start_frame: 240, source_end_frame: 270 },
      { timeline_start_frame: 270, source_start_frame: 270, source_end_frame: 390 },
    ],
  });
  const request = createResolveRequest(cropPlan, { projectName: "Cuts", projectPath: "/workspace/demo" }, false);
  assert.deepEqual(request.segments.map((segment) => segment.framing.scale), [1, 1.15, 1.15, 1]);
  const xml = createFcpXml(cropPlan, probe, {
    hostSourcePath: "/Users/test/projects/test/raw/source.mov",
    projectName: "AI Edit - test",
  });
  assert.equal((xml.match(/<adjust-transform scale="1\.15 1\.15"/gu) || []).length, 2);
  assert.match(xml, /frameDuration="1001\/30000s"/u);
  assert.match(xml, /offset="1001\/125s" start="1001\/125s" duration="1001\/1000s">\n        <adjust-transform scale="1\.15 1\.15"/u);
});

test("heuristic editorial provider preserves the source and delegates only safe cleanup", async () => {
  const quietOutlier = { ...transcript, words: [
    ...transcript.words.slice(0, 3),
    { ...transcript.words[3], start_s: 6.1, end_s: 6.5 },
    { id: "word-5", text: "working.", start_s: 6.8, end_s: 7.2 },
  ] };
  const observations = verifiedQuietObservations(quietOutlier);
  const editorial = await createEditorialPlan(quietOutlier, observations, probe, "heuristic");
  assert.equal(editorial.provider, "heuristic");
  assert.equal(editorial.keep_ranges[0].start_ms, 0);
  assert.equal(editorial.keep_ranges[0].end_ms, 8000);
  const plan = buildEditPlan(quietOutlier, observations, probe, {
    jobId: "job-001",
    projectPath: "/workspace/projects/test",
    sourcePath: "/workspace/projects/test/raw/source.mov",
    fcpxmlPath: "/workspace/projects/test/resolve/timeline.fcpxml",
    projectName: "AI Edit - test",
  }, editorial);
  assert.ok(plan.decisionList.editorial);
  assert.deepEqual(plan.editPlan.segments.map((clip) => [clip.source_start_frame, clip.source_end_frame]), [[0, 45], [171, 240]]);
  assert.match(buildSrt(quietOutlier, plan.editPlan, probe), /Today um we[\s\S]*start working\./u);
});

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
  assert.equal(fillerDecision.start_ms, 900);
  assert.equal(fillerDecision.end_ms, 1200);
  assert.deepEqual(plan.keptWords.map(({ id }) => id), ["word-1", "word-3"]);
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
  assert.equal(plan.editPlan.segments[0].source_end_frame, 28);
  assert.equal(plan.editPlan.segments[1].source_start_frame, 34);
  assert.deepEqual(plan.keptWords.map(({ id }) => id), ["word-1", "word-3"]);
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

test("the native bridge receives the display dimensions of portrait footage", () => {
  const identifiers = { projectName: "Portrait", projectPath: "/workspace/portrait" };
  const video = { width: 1920, height: 1080, rotation: 90 };
  const request = createResolveRequest({}, identifiers, false, { video });
  assert.deepEqual(request.target.portrait_size, { width: 1080, height: 1920 });
  assert.equal(createResolveRequest({}, identifiers, false, { video: { ...video, rotation: 180 } }).target.portrait_size, undefined);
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

const fractionalProbe = {
  format: { duration_s: 3.003 },
  video: { fps: 30000 / 1001, fps_expression: "30000/1001", frames: 90 },
  audio: { sample_rate: 48000 },
};

function compileExplicitRemoval(words, start_ms, end_ms, review_ranges = []) {
  const transcript = { words };
  const observations = buildObservations(transcript, fractionalProbe);
  return buildEditPlan(transcript, observations, fractionalProbe, { jobId: "editorial-trim" }, {
    keep_ranges: [{ start_ms: 0, end_ms: 3003 }],
    remove_ranges: [{ start_ms, end_ms, phrase_ids: ["phrase-000001"], reason: "Test cleanup" }],
    review_ranges,
  });
}

test("skips a fractional-rate pause cut if no complete removable frame fits", () => {
  const words = [
    { id: "before", text: "Before.", start_s: 0, end_s: 1.01 },
    { id: "after", text: "After.", start_s: 1.04, end_s: 3.003 },
  ];
  const plan = compileExplicitRemoval(words, 1010, 1040);
  assert.deepEqual(plan.keptWords, words);
  assert.deepEqual(plan.editPlan.segments.map((s) => [s.source_start_frame, s.source_end_frame]), [[0, 90]]);
  assert.deepEqual(plan.removedIntervals, []);
  assert.match(JSON.stringify(plan.decisionList.skipped_removals), /1010.*1040.*frame|frame.*1010.*1040/iu);
});

test("takes the one complete pause frame between the retained words", () => {
  const words = [
    { id: "before", text: "Before.", start_s: 0, end_s: 1.01 },
    { id: "after", text: "After.", start_s: 1.07, end_s: 3.003 },
  ];
  const plan = compileExplicitRemoval(words, 1010, 1070);
  assert.deepEqual(plan.keptWords, words);
  assert.deepEqual(plan.editPlan.segments.map((s) => [s.source_start_frame, s.source_end_frame, s.timeline_start_frame]), [[0, 31, 0], [32, 90, 31]]);
  const [cut] = plan.decisionList.decisions.filter(({ action }) => action === "remove");
  assert.deepEqual([cut.start_frame, cut.end_frame], [31, 32]);
  assert.equal(plan.editPlan.segments[1].audio_start_sample, 51251);
});

test("can remove a whole word with room around neighboring speech", () => {
  const words = [
    { id: "before", text: "Before.", start_s: 0, end_s: 0.4 },
    { id: "filler", text: "Um", start_s: 1.01, end_s: 1.04 },
    { id: "after", text: "After.", start_s: 2, end_s: 3.003 },
  ];
  const plan = compileExplicitRemoval(words, 1010, 1040);
  assert.deepEqual(plan.keptWords.map(({ id }) => id), ["before", "after"]);
  assert.deepEqual(plan.editPlan.segments.map((s) => [s.source_start_frame, s.source_end_frame]), [[0, 30], [32, 90]]);
});

test("preserves an authorized removal when it shares a frame with retained speech", () => {
  const words = [
    { id: "before", text: "Before", start_s: 0, end_s: 1.012 },
    { id: "filler", text: "uh", start_s: 1.013, end_s: 1.08 },
    { id: "after", text: "after.", start_s: 1.5, end_s: 3.003 },
  ];
  const plan = compileExplicitRemoval(words, 1013, 1080);
  assert.equal(plan.decisionList.skipped_removals[0].review_recommended, true);
  assert.deepEqual(plan.keptWords, words);
  assert.deepEqual(plan.removedIntervals, []);
});

test("retains a whole word when review protects only an interior frame", () => {
  const word = { id: "unclear", text: "Maybe.", start_s: 1.01, end_s: 1.4 };
  const plan = compileExplicitRemoval([word], 1010, 1400, [{ start_ms: 1170, end_ms: 1175 }]);
  assert.deepEqual(plan.keptWords, [word]);
  assert.deepEqual(plan.removedIntervals, []);
});

test("removes a whole filler using the rounded timestamps supplied to the editor", () => {
  const words = [
    { id: "before", text: "Before.", start_s: 0, end_s: 0.4 },
    { id: "filler", text: "Um", start_s: 1.0006, end_s: 1.2994 },
    { id: "after", text: "After.", start_s: 2, end_s: 3.003 },
  ];
  const source = { words };
  const observations = buildObservations(source, fractionalProbe);
  const token = buildEditorialView(source, observations).phrases.flatMap(({ tokens }) => tokens)
    .find(({ id }) => id === "filler");
  assert.deepEqual([token.start_ms, token.end_ms], [1001, 1299]);
  const plan = compileExplicitRemoval(words, token.start_ms, token.end_ms);
  assert.deepEqual(plan.keptWords.map(({ id }) => id), ["before", "after"]);
  assert.deepEqual(plan.editPlan.segments.map((s) => [s.source_start_frame, s.source_end_frame]), [[0, 29], [39, 90]]);

  const automatic = buildEditPlan(source, observations, fractionalProbe, { jobId: "rounded-filler" });
  assert.deepEqual(automatic.keptWords.map(({ id }) => id), ["before", "after"]);
});

test("keeps a word when a rounded proposal covers only part of its token", () => {
  const words = [{ id: "filler", text: "Um", start_s: 1.0006, end_s: 1.2994 }];
  for (const [start, end] of [[1002, 1299], [1001, 1298]]) {
    const plan = compileExplicitRemoval(words, start, end);
    assert.deepEqual(plan.keptWords, words);
    assert.deepEqual(plan.removedIntervals, []);
  }
});

test("shares the minimum one-millisecond token range between observations, editorial view and cuts", () => {
  const source = { words: [{ id: "filler", text: "Um", start_s: 1.0006, end_s: 1.0007 }] };
  const observations = buildObservations(source, fractionalProbe);
  const token = buildEditorialView(source, observations).phrases[0].tokens[0];
  const observation = observations.observations[0];
  assert.deepEqual([token.start_ms, token.end_ms, observation.start_ms, observation.end_ms], [1001, 1002, 1001, 1002]);
  const plan = compileExplicitRemoval(source.words, token.start_ms, token.end_ms);
  assert.deepEqual(plan.keptWords, []);
  assert.deepEqual(plan.editPlan.segments.map((s) => [s.source_start_frame, s.source_end_frame]), [[0, 29], [30, 90]]);
});

test("keeps neighboring speech that shares a frame with a rounded full-token removal", () => {
  const words = [
    { id: "before", text: "Before", start_s: 0, end_s: 1.0005 },
    { id: "filler", text: "um", start_s: 1.0006, end_s: 1.2994 },
    { id: "after", text: "after.", start_s: 2, end_s: 3.003 },
  ];
  const plan = compileExplicitRemoval(words, 1001, 1299);
  assert.deepEqual(plan.keptWords, words);
  assert.deepEqual(plan.removedIntervals, []);
});

test("serializes integer milliseconds without rounding the fractional-frame audio clock", () => {
  const words = [
    { id: "before", text: "Before.", start_s: 0, end_s: 1.01 },
    { id: "after", text: "After.", start_s: 1.07, end_s: 3.003 },
  ];
  const plan = compileExplicitRemoval(words, 1010, 1070);
  assert.deepEqual(plan.removedIntervals, [{ start_ms: 1034, end_ms: 1068 }]);
  const [cut] = plan.decisionList.decisions.filter(({ action }) => action === "remove");
  assert.deepEqual([cut.start_ms, cut.end_ms], [1034, 1068]);
  assert.deepEqual(plan.editPlan.segments.map((segment) => [
    segment.source_start_ms, segment.source_end_ms, segment.audio_start_sample, segment.audio_end_sample,
  ]), [[0, 1034, 0, 49650], [1068, 3003, 51251, 144144]]);
});

test("keep-list omissions leave spare frames at both edges without restoring discarded words", () => {
  const transcript = { words: [
    { id: "first", text: "First", start_s: 0, end_s: 1 },
    { id: "drop", text: "oops", start_s: 1.04, end_s: 1.5 },
    { id: "last", text: "last.", start_s: 2.01, end_s: 3.003 },
  ] };
  const result = buildEditPlan(transcript, buildObservations(transcript, fractionalProbe), fractionalProbe,
    { jobId: "handles" }, { keep_ranges: [{ start_ms: 0, end_ms: 1000 }, { start_ms: 2010, end_ms: 3003 }] });
  assert.deepEqual(result.editPlan.segments.map((s) => [s.source_start_frame, s.source_end_frame]), [[0, 31], [58, 90]]);
  assert.ok(result.decisionList.decisions.some((d) => d.adjustment_reasons?.includes("speech_handle")));
  assert.deepEqual(result.keptWords.map((word) => word.id), ["first", "last"]);
});

test("automatic speech cleanup preserves a reaction sharing a filler frame", () => {
  const transcript = {
    words: [{ id: "filler", text: "uh", start_s: 1, end_s: 1.21 }],
    timing_markers: [{ type: "audio_event", text: "(laugh)", start_s: 1.22, end_s: 1.5 }],
  };
  const result = buildEditPlan(transcript, buildObservations(transcript, fractionalProbe), fractionalProbe, { jobId: "reaction" });
  assert.deepEqual(result.removedIntervals, []);
  assert.deepEqual(result.keptWords, transcript.words);
});

test("automatic removals check reaction frames after expanding rounded word times", () => {
  const media = { ...probe, video: { fps: 25, fps_expression: "25", frames: 200 } };
  for (const [start_s, end_s, eventStart, eventEnd] of [
    [1, 1.2004, 1.21, 1.23],
    [0.9996, 1.2, 0.97, 0.99],
  ]) {
    const transcript = {
      words: [{ id: "filler", text: "uh", start_s, end_s }],
      timing_markers: [{ type: "audio_event", text: "(laugh)", start_s: eventStart, end_s: eventEnd }],
    };
    const result = buildEditPlan(transcript, buildObservations(transcript, media), media, { jobId: "rounded" });
    assert.deepEqual(result.removedIntervals, []);
    assert.deepEqual(result.keptWords, transcript.words);
    assert.deepEqual(result.decisionList.skipped_removals[0].adjustment_reasons, ["audio_event"]);
  }
});

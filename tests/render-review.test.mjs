import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { run } from "../src/lib/runtime.mjs";
import { meaningFindings, reviewRender, reviewWindows, measureAudio, measureVideo, inspectWindow } from "../src/lib/render-review.mjs";

const plan = {
  timeline_timebase: "30000/1001",
  segments: [
    { timeline_start_frame: 0, source_start_frame: 10, source_end_frame: 40 },
    { timeline_start_frame: 30, source_start_frame: 90, source_end_frame: 120 },
  ],
};

test("a midpoint cut includes both source sides and keeps representative anchors unique", () => {
  const windows = reviewWindows(plan, [{ id: "w", text: "hello", start_s: 3.1, end_s: 3.2 }], [
    { start_ms: 990, end_ms: 1200, text: "hello" },
  ]);
  assert.deepEqual(windows.map(w => w.anchor), [30, 0, 15, 45, 59]);
  const cut = windows[0];
  assert.deepEqual(cut.output_frames, [15, 45]);
  assert.deepEqual(cut.sources.map(s => s.source_frames), [[25, 40], [90, 105]]);
  assert.equal(cut.sources[1].words[0].id, "w");
  assert.equal(cut.captions[0].text, "hello");
  assert.equal(cut.cut, true);
  const tiny = reviewWindows({ ...plan, segments: [{ ...plan.segments[0], source_end_frame: 11 }] }, [], []);
  assert.deepEqual(tiny.map(w => w.output_frames), [[0, 1]]);
});

test("measurements flag a hard transition, pop and silence as uncertain, and tolerate clean input", () => {
  const pcm = Buffer.alloc(48000 * 2);
  pcm.writeInt16LE(32767, 48000);
  const pixels = Buffer.concat([Buffer.alloc(4), Buffer.alloc(4, 255)]);
  const w = { anchor: 30, audio: measureAudio(pcm), video: measureVideo(pixels, 4) };
  const flags = inspectWindow(w);
  assert.deepEqual(flags.map(f => f.kind).sort(), ["audio_gap", "audio_pop", "visual_discontinuity"]);
  assert.ok(flags.every(f => f.status === "needs_review" && f.window === 30 && f.confidence < 1));
  assert.deepEqual(inspectWindow({ ...w, audio: measureAudio(Buffer.alloc(96000, 10)), video: measureVideo(Buffer.alloc(8), 4) }), []);
  assert.throws(() => measureVideo(Buffer.alloc(0), 4), /frame/i);
});

test("preview chapter anchors include expected titles and overlapping cards", () => {
  const chapters = [
    { segment_index: 0, timeline_start_frame: 2, segment_offset_seconds: 0.06, title: "First" },
    { segment_index: 0, timeline_start_frame: 10, segment_offset_seconds: 0.33, title: "Second" },
  ];
  const windows = reviewWindows({ ...plan, chapters }, [], [], { preview: true });
  const card = windows.find(w => w.anchor === 10);
  assert.deepEqual(card.overlays.map(o => o.title), ["First", "Second"]);
  const flags = inspectWindow({ ...card, audio: measureAudio(Buffer.alloc(2)), video: measureVideo(Buffer.alloc(4), 4) });
  assert.equal(flags[0].kind, "overlay_overlap");
  const repaired = reviewWindows({ ...plan, chapters }, [], [], { preview: true, trimOverlaps: true });
  assert.equal(repaired.find(w => w.anchor === 2).overlays[0].last, 9);
  assert.deepEqual(repaired.find(w => w.anchor === 10).overlays.map(c => c.title), ["Second"]);
  const tied = reviewWindows({ ...plan, chapters: [chapters[0], chapters[0]] }, [], [], { preview: true, trimOverlaps: true });
  assert.equal(tied.find(w => w.anchor === 2).overlays.length, 2);
  assert.equal(flags[0].check_type, "deterministic");
  assert.ok(!reviewWindows({ ...plan, chapters }, [], []).some(w => w.anchor === 10));
});

test("render evidence locates the actual transition at a fractional-rate join", {
  skip: spawnSync("ffmpeg", ["-version"]).status !== 0,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "review-clock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await run("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "color=black:size=160x90:rate=30000/1001",
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono",
    "-vf", "drawbox=color=white:t=fill:enable='gte(n,30)'", "-t", "2.002",
    "-c:v", "libx264", "-threads", "1", "-c:a", "aac", join(root, "final.mp4"),
  ]);
  const timeline = { ...plan, plan_id: "clock", segments: plan.segments.map((s, i) => ({
    ...s, segment_id: "clip-" + i, decision_id: "keep", source_id: "camera",
  })) };
  await reviewRender({ jobPath: root, outputPath: root }, timeline, { words: [] }, {
    pass: 2, cues: [{ number: "1", start_ms: 1002, end_ms: 1200 }], warning: "bad cue", cueIndex: 0,
  });
  const report = JSON.parse(await readFile(join(root, "validation/render-review.json"), "utf8"));
  const cut = report.windows.find(w => w.cut);
  assert.equal(cut.output_frames[0] + cut.video.change_frame, 30);
  assert.match(cut.frames[0].path, /^render-frames\/pass-2\//u);
  const gap = report.findings.find(f => f.kind === "audio_gap" && f.window === 30);
  assert.equal(gap.id, "audio_gap:30");
  assert.equal(gap.plan_id, "clock");
  assert.deepEqual(gap.output_frames, [15, 45]);
  assert.deepEqual(gap.sources.map(s => s.source_frames), [[25, 40], [90, 105]]);
  assert.deepEqual(gap.sources.map(s => s.segment_id), ["clip-0", "clip-1"]);
  assert.ok(gap.sources.every(s => s.decision_id === "keep" && s.source_id === "camera" && !s.words));
  assert.equal(gap.element.sample_rate, 48000);
  assert.deepEqual(gap.element.output_samples, [24024, 72072]);
  assert.equal(report.findings.find(f => f.kind === "caption_error").element.cue_index, 0);
  assert.equal(report.findings.find(f => f.kind === "visual_discontinuity").element.change_frame, 30);
  assert.ok(cut.frames.some(f => f.output_frame === 29));
  assert.ok(cut.frames.some(f => f.output_frame === 30));
  assert.ok(report.findings.some(f => f.window === 30 && f.kind === "visual_discontinuity"));
  assert.ok(report.findings.some(f => f.window === 30 && f.kind === "audio_gap"));
  assert.ok(report.windows.some(w => w.frames.some(f => f.output_frame === 59)));
  const longer = { ...plan, segments: [plan.segments[0], { ...plan.segments[1], source_end_frame: 121 }] };
  await assert.rejects(reviewRender({ jobPath: root, outputPath: root }, longer, { words: [] }), /anchor 60/u);
});

test("inclusive card end at four seconds shares one frame with the next title", () => {
  const chapters = [0, 120].map(frame => ({ timeline_start_frame: frame, segment_index: 0, segment_offset_seconds: frame / 30 }));
  const long = { timeline_timebase: "30", chapters, segments: [{ ...plan.segments[0], source_end_frame: 200 }] };
  const windows = reviewWindows(long, [], [], { preview: true });
  assert.equal(windows.find(w => w.anchor === 120).overlays.length, 2);
});

test("one frame render supplies a single evidence image", { skip: spawnSync("ffmpeg", ["-version"]).status !== 0 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "review-frame-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await run("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "color=size=160x90:rate=30",
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "0.033333",
    "-c:v", "libx264", "-threads", "1", "-c:a", "aac", join(root, "final.mp4"),
  ]);
  const tiny = { timeline_timebase: "30", segments: [{ ...plan.segments[0], source_end_frame: 11 }] };
  await reviewRender({ jobPath: root, outputPath: root }, tiny, { words: [] });
  const report = JSON.parse(await readFile(join(root, "validation/render-review.json"), "utf8"));
  assert.deepEqual(report.windows.map(w => w.frames.length), [1]);
});

test("audio follows the window clock across late starts, packet gaps and early endings", {
  skip: spawnSync("ffmpeg", ["-version"]).status !== 0,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "review-gap-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await run("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "color=size=160x90:rate=30:duration=5",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4.65",
    "-af", "aselect='gte(t,0.35)*not(between(t,2.3,2.7))'",
    "-c:v", "libx264", "-threads", "1", "-c:a", "aac", join(root, "final.mp4"),
  ]);
  const timeline = { timeline_timebase: "30", segments: [{ timeline_start_frame: 0, source_start_frame: 0, source_end_frame: 150 }] };
  await reviewRender({ jobPath: root, outputPath: root }, timeline, { words: [] });
  const report = JSON.parse(await readFile(join(root, "validation/render-review.json"), "utf8"));
  assert.deepEqual(report.findings.filter(f => f.kind === "audio_gap").map(f => f.window), [0, 75, 149]);
  for (const { audio, output_frames: [start, end] } of report.windows) {
    assert.equal(audio.samples, (end - start) * 1600);
  }
  assert.equal(report.windows[0].audio.quiet_samples[0], 0);
  assert.equal(report.windows.at(-1).audio.quiet_samples[1], 25600);
});

test("damaged video fails review even if the decoder conceals the missing frame", {
  skip: ["ffmpeg", "ffprobe"].some(tool => spawnSync(tool, ["-version"]).status !== 0),
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "review-corrupt-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "final.mp4");
  await run("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "color=size=160x90:rate=30:duration=5",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=5",
    "-c:v", "libx264", "-threads", "1", "-c:a", "aac", path,
  ]);
  const { stdout } = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_packets",
    "-show_entries", "packet=pts_time,pos,size", "-of", "json", path]);
  const packet = JSON.parse(stdout).packets.find(p => Number(p.pts_time) === 2.5);
  const bytes = await readFile(path);
  bytes.fill(0, Number(packet.pos), Number(packet.pos) + Number(packet.size));
  await writeFile(path, bytes);
  const timeline = { plan_id: "damaged", timeline_timebase: "30",
    segments: [{ timeline_start_frame: 0, source_start_frame: 0, source_end_frame: 150 }] };
  await assert.rejects(reviewRender({ jobPath: root, outputPath: root }, timeline, { words: [] }), /decode.*anchor/iu);
  const report = JSON.parse(await readFile(join(root, "validation/render-review.json"), "utf8"));
  assert.equal(report.status, "failed");
  assert.equal(report.job_id, "damaged");
  assert.ok(Number.isInteger(report.anchor));
});

test("a removed word at the exact fractional cut stays out of retained source evidence", () => {
  const timeline = { ...plan, segments: [
    { timeline_start_frame: 0, source_start_frame: 0, source_end_frame: 30 },
    { timeline_start_frame: 30, source_start_frame: 60, source_end_frame: 90 },
  ] };
  const [cut] = reviewWindows(timeline, [
    { id: "outgoing", start_s: 0.9, end_s: 1.001 },
    { id: "removed", start_s: 1.001, end_s: 1.4 },
    { id: "incoming", start_s: 2.002, end_s: 2.2 },
  ], []);
  assert.deepEqual(cut.sources.map(source => source.words.map(w => w.id)), [["outgoing"], ["incoming"]]);
});

test("draft findings identify the protected edit and source without a render", () => {
  const timeline = { plan_id: "draft", segments: [{ ...plan.segments[0], segment_id: "s1", decision_id: "keep", source_id: "original" }] };
  const [finding] = meaningFindings(timeline, { video: { fps: 30, frames: 50 } },
    [{ start_ms: 500, end_ms: 600, reason: "unclear" }], "draft.fcpxml");
  assert.equal(finding.plan_id, "draft");
  assert.equal(finding.decision_id, "keep");
  assert.equal(finding.source_id, "original");
  assert.deepEqual(finding.output_frames, [5, 8]);
  assert.equal(finding.element.type, "editorial_range");
});

test("adjacent titles retain the final two frames of a 30 fps shot", () => {
  const chapters = [28, 29].map(frame => ({
    segment_index: 0, timeline_start_frame: frame, segment_offset_seconds: frame / 30, title: String(frame),
  }));
  const timeline = { ...plan, timeline_timebase: "30", chapters };
  const windows = reviewWindows(timeline, [], [], { preview: true, trimOverlaps: true });
  for (const chapter of chapters) {
    const frame = chapter.timeline_start_frame;
    assert.deepEqual(windows.find(w => w.anchor === frame)?.overlays.map(c => [c.first, c.last]), [[frame, frame]]);
  }
});

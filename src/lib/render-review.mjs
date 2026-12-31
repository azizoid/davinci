import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sourceRangeToFrames } from "./plan.mjs";
import { previewCards } from "./render.mjs";
import { parseRational, run, writeJson, writeText } from "./runtime.mjs";
import { classifySourceWords } from "./word-safe.mjs";

const sampleRate = 48000;
const width = 64;
const height = 36;

function timelineEnd(segment) {
  return segment.timeline_start_frame + segment.source_end_frame - segment.source_start_frame;
}

// All intervals are half-open. A join belongs to the incoming segment.
export function reviewWindows(plan, words, cues, { extraAnchors = [], preview = false, trimOverlaps = false, probe } = {}) {
  const fps = parseRational(plan.timeline_timebase);
  const retained = classifySourceWords({ words }, plan, probe ?? { video: { fps } })
    .filter(entry => entry.status === "kept");
  const total = timelineEnd(plan.segments.at(-1));
  const cuts = new Set(plan.segments.slice(1).map(s => s.timeline_start_frame));
  const cards = preview ? previewCards(plan, trimOverlaps) : [];
  const anchors = new Set([...cuts, 0, Math.floor(total / 4), Math.floor(total / 2),
    Math.floor(3 * total / 4), total - 1, ...extraAnchors, ...cards.map(c => c.first)]);
  const radius = Math.ceil(fps / 2);
  return [...anchors].map(anchor => {
    const start = Math.max(0, anchor - radius);
    const end = Math.min(total, anchor + radius);
    const sources = [];
    for (const segment of plan.segments) {
      if (segment.timeline_start_frame >= end) break;
      if (timelineEnd(segment) <= start) continue;
      const from = Math.max(start, segment.timeline_start_frame);
      const to = Math.min(end, timelineEnd(segment));
      const offset = segment.source_start_frame - segment.timeline_start_frame;
      sources.push({
        ...editReference(segment), output_frames: [from, to], source_frames: [from + offset, to + offset],
        words: retained.filter(w => w.end_frame > from && w.start_frame < to)
          .map(({ word: { id, text, start_s, end_s } }) => ({ id, text, start_s, end_s })),
      });
    }
    const captions = cues.filter(c => c.end_ms * fps > start * 1000 && c.start_ms * fps < end * 1000);
    const overlays = cards.filter(c => c.first <= anchor && anchor <= c.last);
    return { anchor, cut: cuts.has(anchor), output_frames: [start, end], sources, captions, overlays };
  });
}

function editReference({ segment_id, decision_id, source_id }) {
  return { segment_id, decision_id, source_id };
}

export function meaningFindings(plan, probe, ranges, evidence) {
  return ranges.flatMap(range => {
    const { start_frame, end_frame } = sourceRangeToFrames(range, probe);
    return plan.segments.flatMap(segment => {
      const start = Math.max(start_frame, segment.source_start_frame);
      const end = Math.min(end_frame, segment.source_end_frame);
      if (start >= end) return [];
      const offset = segment.timeline_start_frame - segment.source_start_frame;
      return [{
        kind: "meaning_uncertain", check_type: "editorial", status: "needs_review", confidence: "unknown",
        id: `meaning_uncertain:${segment.segment_id}:${start}-${end}`, plan_id: plan.plan_id,
        element: { type: "editorial_range", start_ms: range.start_ms, end_ms: range.end_ms },
        reason: range.reason, ...editReference(segment), source_frames: [start, end],
        output_frames: [start + offset, end + offset], evidence,
      }];
    });
  });
}

export function measureAudio(pcm) {
  let previous = 0, step = 0, position = 0, quiet = 0, gap = 0, gapEnd = 0, sum = 0;
  for (let i = 0; i < pcm.length / 2; i++) {
    const value = pcm.readInt16LE(i * 2) / 32768;
    sum += value * value;
    const change = Math.abs(value - previous);
    if (i && change > step) {
      step = change;
      position = i;
    }
    previous = value;
    quiet = Math.abs(value) < 0.001 ? quiet + 1 : 0;
    if (quiet > gap) {
      gap = quiet;
      gapEnd = i + 1;
    }
  }
  const samples = pcm.length / 2;
  return { samples, sample_rate: sampleRate, rms: samples ? Math.sqrt(sum / samples) : 0,
    max_step: step, step_sample: position, quiet_samples: [gapEnd - gap, gapEnd] };
}

export function measureVideo(gray, size = width * height) {
  if (!gray.length || gray.length % size) throw new Error("Missing or incomplete rendered frame.");
  let max = 0, index = 0;
  for (let i = size; i < gray.length; i += size) {
    let sum = 0;
    for (let j = i; j < i + size; j++) sum += Math.abs(gray[j] - gray[j - size]);
    const delta = sum / (255 * size);
    if (delta > max) {
      max = delta;
      index = i / size;
    }
  }
  return { count: gray.length / size, max_luma_delta: max, change_frame: index };
}

export function inspectWindow({ anchor, audio, video, overlays = [] }) {
  const findings = [];
  function flag(kind) {
    findings.push({ kind, window: anchor, check_type: "heuristic", status: "needs_review", confidence: 0.5 });
  }
  if (overlays.length > 1 && overlays.some(c => c.first === anchor)) {
    findings.push({ kind: "overlay_overlap", window: anchor, check_type: "deterministic", status: "needs_review", confidence: 1 });
  }
  if (video.max_luma_delta >= 0.3) flag("visual_discontinuity");
  if (audio.max_step >= 0.8) flag("audio_pop");
  if (!audio.samples || audio.quiet_samples[1] - audio.quiet_samples[0] >= sampleRate * 0.2) flag("audio_gap");
  return findings;
}

async function collectWindow(path, directory, window, rate, framesPath) {
  const fps = parseRational(rate);
  const [start, end] = window.output_frames;
  const samples = Math.round(end * sampleRate / fps) - Math.round(start * sampleRate / fps);
  // Input seeking rebases timestamps to this window. Preserve offsets and packet
  // gaps before raw PCM loses its timestamps, then cover the full picture tail.
  const audioFilter = `aresample=${sampleRate}:async=1:first_pts=0,` +
    `apad=whole_len=${samples},atrim=end_sample=${samples}`;
  const temp = await mkdtemp(join(tmpdir(), "render-review-"));
  try {
    // Decode one bounded interval once. Sample video on the plan clock even for VFR input.
    const { stdout, stderr } = await run("ffmpeg", [
      "-v", "error", "-xerror", "-nostdin", "-ss", (start / fps).toFixed(6), "-t", ((end - start) / fps).toFixed(6), "-i", path,
      "-filter_complex", "[0:v:0]fps=" + rate + ":start_time=0,trim=end_frame=" + (end - start) + ",split[a][b];[a]scale=320:-2[image];[b]scale=64:36,format=gray[gray]",
      "-map", "[image]", "-threads", "1", "-q:v", "3", "-start_number", "0", join(temp, "%d.jpg"),
      "-map", "[gray]", "-threads", "1", "-f", "rawvideo", "pipe:1",
      "-map", "0:a:0", "-af", audioFilter, "-ac", "1", "-f", "s16le", join(temp, "audio.raw"),
    ], { encoding: "buffer" }).catch(cause => {
      throw new Error(`Could not decode render at review anchor ${window.anchor}.`, { cause });
    });
    // Some demuxers report errors without setting a failing exit status.
    if (stderr.length) throw new Error(`Decode error at review anchor ${window.anchor}: ${stderr.toString().slice(0, 300)}`);
    window.audio = measureAudio(await readFile(join(temp, "audio.raw")));
    window.video = measureVideo(stdout);
    const pivot = window.anchor - start;
    if (pivot >= window.video.count) throw new Error(`Missing rendered frame at review anchor ${window.anchor}.`);
    const change = window.video.change_frame;
    const indices = new Set([0, pivot - 1, pivot, change - 1, change, window.video.count - 1]);
    window.frames = [];
    for (const index of [...indices].sort((a, b) => a - b)) {
      if (index < 0 || index >= window.video.count) continue;
      const file = join(framesPath, `${window.anchor}-${index}.jpg`);
      await writeText(join(directory, file), await readFile(join(temp, index + ".jpg")));
      window.frames.push({ output_frame: start + index, path: file });
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

function linkFinding(plan, finding, window, element) {
  const end = timelineEnd(plan.segments.at(-1));
  const sources = window ? window.sources.map(({ words, ...span }) => span) : plan.segments.map(segment => ({
    ...editReference(segment), source_frames: [segment.source_start_frame, segment.source_end_frame],
    output_frames: [segment.timeline_start_frame, timelineEnd(segment)],
  }));
  return {
    ...finding, id: `${finding.kind}:${window?.anchor ?? "timeline"}`, plan_id: plan.plan_id,
    output_frames: window?.output_frames ?? [0, end], sources, element,
  };
}

function affectedElement(kind, window, fps) {
  const { audio, video, overlays, output_frames: [start] } = window;
  if (kind === "overlay_overlap") {
    return { type: "chapter_cards", chapter_indices: overlays.map(c => c.chapter_index) };
  }
  if (kind === "visual_discontinuity") return { type: "picture", change_frame: start + video.change_frame };
  const offset = Math.round(start * audio.sample_rate / fps);
  const samples = kind === "audio_pop" ? [audio.step_sample - 1, audio.step_sample + 1]
    : audio.samples ? audio.quiet_samples : [0, Math.round(window.output_frames[1] * audio.sample_rate / fps) - offset];
  return { type: "audio_mix", stream: 0, sample_rate: audio.sample_rate, output_samples: samples.map(n => offset + n) };
}

export async function reviewRender(workspace, plan, transcript, options = {}) {
  const { cues = [], warning, cueIndex, missingWordFrame, preview = false, probe, trimOverlaps, pass } = options;
  const framesPath = pass ? join("render-frames", `pass-${pass}`) : "render-frames";
  const directory = join(workspace.jobPath, "validation");
  const report = join(directory, "render-review.json");
  const path = join(workspace.outputPath, "final.mp4");
  const fps = parseRational(plan.timeline_timebase);
  const cue = cues[cueIndex];
  const frame = missingWordFrame ?? Math.floor(cue?.start_ms * fps / 1000);
  const located = frame >= 0 && frame < timelineEnd(plan.segments.at(-1));
  const windows = reviewWindows(plan, transcript.words, cues, { extraAnchors: located ? [frame] : [], preview, trimOverlaps, probe });
  const findings = [];
  if (warning) findings.push(linkFinding(plan, {
    kind: "caption_error", check_type: "deterministic", status: "needs_review", confidence: 1,
    reason: warning, cue, ...(located ? { window: frame } : { scope: "whole_timeline", windows: windows.map(w => w.anchor) }),
  }, windows.find(w => w.anchor === frame), {
    type: "caption", file: "captions.srt", cue_index: cueIndex, missing_word_frame: missingWordFrame,
  }));
  // Invalidate prior evidence before replacing any frames on resume.
  await writeJson(report, { job_id: plan.plan_id, status: "collecting" });
  for (const window of windows) {
    try {
      await collectWindow(path, directory, window, plan.timeline_timebase, framesPath);
    } catch (error) {
      await writeJson(report, { job_id: plan.plan_id, status: "failed", anchor: window.anchor, message: error.message.slice(0, 500) });
      throw error;
    }
    for (const finding of inspectWindow(window)) {
      findings.push(linkFinding(plan, finding, window, affectedElement(finding.kind, window, fps)));
    }
  }
  const status = findings.length ? "needs_review" : "no_flags";
  await writeJson(report, {
    schema_version: "1.0", job_id: plan.plan_id, timebase: plan.timeline_timebase, status,
    media: "final.mp4", pass, windows, findings,
    manual_checks: [{ kind: "overlay", check_type: "human", status: "pending",
      instruction: "Inspect sampled frames for clipped, obscured or mistimed overlays and compare with sidecar cues." }],
  });
  return { report: "render-review.json", windows: windows.length, findings: findings.length, review_status: status };
}

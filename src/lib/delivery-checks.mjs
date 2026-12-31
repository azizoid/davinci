import { readFile, stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { DOMParser, onWarningStopParsing } from "@xmldom/xmldom";

import { buildEditPlan, sourceFrameCount, sourceRangeToFrames } from "./plan.mjs";
import { displayDimensions, probeMedia } from "./probe.mjs";
import { parseRational, writeJson } from "./runtime.mjs";
import { assertWholeWords, classifySourceWords } from "./word-safe.mjs";

export function trackDeliveryChecks(reportPath, jobId, previous) {
  const priorChecks = previous?.job_id === jobId && Array.isArray(previous.checks) ? previous.checks : [];
  const report = { schema_version: "1.0", job_id: jobId, status: "pending", checks: [...priorChecks] };
  const record = (entry) => {
    const index = report.checks.findIndex(({ name }) => name === entry.name);
    if (index >= 0) report.checks[index] = entry;
    else report.checks.push(entry);
  };
  return {
    async check(name, verify, { optional = false } = {}) {
      let details;
      try {
        details = await verify();
      } catch (error) {
        const message = error.message.slice(0, 500);
        if (optional) {
          record({ name, status: "warning", message });
          await writeJson(reportPath, report);
          return { warning: message, error };
        }
        report.status = "failed";
        record({ name, status: "failed", message });
        await writeJson(reportPath, report);
        throw error;
      }
      record({ name, status: "passed", ...details });
      await writeJson(reportPath, report);
      return details;
    },
    async finish() {
      report.status = "passed";
      await writeJson(reportPath, report);
    },
  };
}

export function verifyEditPlan(plan, probe, sourceTiming, transcript) {
  const rate = plan.timeline_timebase;
  const fps = parseRational(rate);
  const frameLimit = sourceFrameCount(probe);
  if (typeof rate !== "string" || !/^\d+(?:\/[1-9]\d*)?$/u.test(rate) || !(fps > 0)
    || !Number.isFinite(fps) || plan.source_timebase !== rate || !(Math.abs(probe.video.fps - fps) <= 1e-7)
    || !Number.isSafeInteger(frameLimit) || frameLimit <= 0) {
    throw new Error("Edit plan has an invalid source or timeline timebase.");
  }
  if (!Array.isArray(plan.segments) || !plan.segments.length) throw new Error("Edit plan contains no kept footage.");
  const duration = sourceTiming?.duration_s;
  const frameTolerance = 1 / fps + 1e-7;
  if (sourceTiming && (!(duration > 0) || Math.abs(frameLimit / fps - duration) > frameTolerance)) {
    throw new Error("Editing media picture duration differs from the original presentation by more than one frame.");
  }
  let timelineFrames = 0;
  let selectedSeconds = 0;
  let previousRequestedEnd = 0;
  let pictureIsContinuous = true;
  let previousEnd = 0;
  for (const segment of plan.segments) {
    const { source_start_frame: start, source_end_frame: end, timeline_start_frame: offset } = segment;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < previousEnd
      || end <= start || end > frameLimit || offset !== timelineFrames) {
      throw new Error(`Edit plan contains an invalid frame range or timeline offset in ${segment.segment_id}.`);
    }
    if (sourceTiming) {
      const { source_start_ms: requestedStart, source_end_ms: requestedEnd } = segment;
      const requestedStartSeconds = requestedStart / 1000;
      const requestedEndSeconds = Math.min(requestedEnd / 1000, duration);
      // Allow millisecond serialization to round outward; exact frame checks still enforce the one-frame limit.
      if (!Number.isFinite(requestedStart) || !Number.isFinite(requestedEnd) || requestedStart < 0
        || requestedEnd / 1000 > duration + frameTolerance + 0.0005 || requestedEndSeconds <= requestedStartSeconds
        || Math.abs(start / fps - requestedStartSeconds) > frameTolerance
        || Math.abs(end / fps - requestedEndSeconds) > frameTolerance) {
        throw new Error(`The requested picture range in ${segment.segment_id} is not represented within one frame. Use replan to rebuild the edit.`);
      }
      if (Math.abs(requestedStartSeconds - previousRequestedEnd) > 1e-7) pictureIsContinuous = false;
      previousRequestedEnd = requestedEndSeconds;
      selectedSeconds += requestedEndSeconds - requestedStartSeconds;
    }
    const scale = segment.framing?.scale;
    if (!Number.isFinite(scale) || scale < 1) throw new Error(`Invalid framing in ${segment.segment_id}.`);
    previousEnd = end;
    timelineFrames += end - start;
  }
  for (const chapter of plan.chapters || []) {
    const segment = plan.segments[chapter.segment_index];
    const frame = chapter.source_frame;
    if (!segment || !Number.isSafeInteger(frame) || frame < segment.source_start_frame || frame >= segment.source_end_frame
      || chapter.timeline_start_frame !== segment.timeline_start_frame + frame - segment.source_start_frame) {
      throw new Error(`Chapter is outside its planned clip: ${chapter.title}.`);
    }
  }
  if (transcript) assertWholeWords(classifySourceWords(transcript, plan, probe));
  const coversWholePicture = Boolean(sourceTiming && pictureIsContinuous && Math.abs(previousRequestedEnd - duration) <= 0.001);
  if (coversWholePicture && Math.abs(timelineFrames / fps - duration) > frameTolerance) {
    throw new Error("The keep-all timeline does not cover the original picture within one frame.");
  }
  return {
    frames: timelineFrames,
    segments: plan.segments.length,
    frame_rate: fps,
    ...(sourceTiming ? {
      original_picture_seconds: duration, selected_picture_seconds: selectedSeconds, covers_whole_picture: coversWholePicture,
    } : {}),
  };
}

function firstMissingSourceFrame(segments, start, end) {
  let nextRequired = start;
  for (const segment of segments) {
    if (nextRequired >= end || segment.source_start_frame > nextRequired) break;
    nextRequired = Math.max(nextRequired, segment.source_end_frame);
  }
  return nextRequired < end ? nextRequired : null;
}

export function verifyReviewCoverage(plan, reviewRanges, probe) {
  const uniqueRanges = new Map(reviewRanges.map((range) => [`${range.start_ms}:${range.end_ms}`, range]));
  for (const range of uniqueRanges.values()) {
    const { start_frame: start, end_frame: end } = sourceRangeToFrames(range, probe);
    const missing = firstMissingSourceFrame(plan.segments, start, end);
    if (missing !== null) {
      throw new Error(`Saved edit plan omits review footage at ${range.start_ms}–${range.end_ms} ms (missing source frame ${missing}). Use replan to create a safe revision.`);
    }
  }
  return { review_ranges: uniqueRanges.size };
}

export function verifySavedPauseProtection(plan, { transcript, observations, probe }, editorial, pacing) {
  const protectedPauses = observations.observations.filter((item) =>
    item.types.includes("pause_candidate") && (pacing === "tight" || item.protection_reasons?.length));
  let expectedSegments;
  for (const pause of protectedPauses) {
    const { start_frame: first, end_frame: last } = sourceRangeToFrames(pause, probe);
    if (firstMissingSourceFrame(plan.segments, first, last) === null) continue;
    // A cut in this pause can still be valid if the saved editorial choices authorize it.
    // Replay the saved handle policy. Earlier plans kept no extra frames.
    expectedSegments ??= buildEditPlan(transcript, observations, probe, {
      jobId: plan.plan_id, pacing, handleFrames: plan.speech_handle_frames ?? 0,
    }, editorial).editPlan.segments;
    for (const expected of expectedSegments) {
      const start = Math.max(first, expected.source_start_frame);
      const end = Math.min(last, expected.source_end_frame);
      if (start >= end) continue;
      const missing = firstMissingSourceFrame(plan.segments, start, end);
      if (missing !== null) {
        throw new Error(`Saved edit plan removes a protected pause at ${pause.start_ms}–${pause.end_ms} ms (missing source frame ${missing}). Use replan to create a safe revision.`);
      }
    }
  }
  return { protected_pauses: protectedPauses.length };
}

function srtTimeMs(timestamp) {
  const match = timestamp?.match(/^(\d{2,}):([0-5]\d):([0-5]\d),(\d{3})$/u);
  if (!match) return NaN;
  const [hours, minutes, seconds, millis] = match.slice(1).map(Number);
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + millis;
}

export async function readCaptionCues(srtPath) {
  const content = (await readFile(srtPath, "utf8")).replaceAll("\r\n", "\n").trim();
  const cues = content ? content.split(/\n(?:[ \t]*\n)+/u) : [];
  return cues.map(cue => {
    const [number, timing, ...lines] = cue.split("\n");
    const [startTime, endTime, ...extraTimes] = timing?.trim().split(/\s+-->\s+/u) || [];
    return { number, start_ms: srtTimeMs(startTime), end_ms: srtTimeMs(endTime), extraTimes, text: lines.join(" ").trim() };
  });
}

export async function verifyCaptions(srtPath, transcript, editPlan, probe) {
  return verifyCaptionCues(await readCaptionCues(srtPath), transcript, editPlan, probe);
}

export function verifyCaptionCues(cues, transcript, editPlan, probe) {
  const classified = classifySourceWords(transcript, editPlan, probe);
  assertWholeWords(classified);
  const retained = classified.filter(({ status }) => status === "kept");
  const fps = parseRational(editPlan.timeline_timebase || probe.video.fps_expression) || probe.video.fps;
  const frameMs = 1000 / fps;
  const final = editPlan.segments.at(-1);
  const outputFrames = final ? final.timeline_start_frame + final.source_end_frame - final.source_start_frame : 0;
  const durationMs = Math.round(outputFrames * frameMs);
  // SRT uses whole milliseconds, so include the rounding of one frame's duration.
  const toleranceMs = Math.ceil(frameMs);
  let previousEnd = 0;
  let wordIndex = 0;
  for (const [cueIndex, cue] of cues.entries()) {
    const cueError = detail => Object.assign(new Error(`Caption cue ${cueIndex + 1} ${detail}`), { cueIndex });
    const { number, start_ms: start, end_ms: end, text, extraTimes } = cue;
    if (number.trim() !== String(cueIndex + 1) || extraTimes.length || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)
      || start < previousEnd || end <= start || end > durationMs) {
      throw cueError(`has invalid time or ordering.`);
    }
    previousEnd = end;

    if (!text) throw cueError(`has no text.`);
    const terms = text.split(/\s+/u);
    const first = retained[wordIndex];
    let last;
    let latestEndFrame = 0;
    let termIndex = 0;
    while (termIndex < terms.length) {
      const match = retained[wordIndex];
      if (!match) throw cueError(`contains unexpected text: ${terms[termIndex]}.`);
      const expected = match.word.text.trim().split(/\s+/u);
      if (expected.some((term, offset) => term !== terms[termIndex + offset])) {
        throw cueError(`differs from source word ${match.word.id} (${match.word.text}).`);
      }
      last = match;
      latestEndFrame = Math.max(latestEndFrame, match.end_frame);
      wordIndex++;
      termIndex += expected.length;
    }
    if (Math.abs(start - Math.round(first.start_frame * frameMs)) > toleranceMs
      || Math.abs(end - Math.round(latestEndFrame * frameMs)) > toleranceMs) {
      throw cueError(`times differ from source words ${first.word.id}–${last.word.id}.`);
    }
  }
  if (wordIndex < retained.length) {
    const missing = retained[wordIndex];
    throw Object.assign(new Error(`Caption file ends before retained source word ${missing.word.id}.`), {
      missingWordFrame: missing.start_frame,
    });
  }
  return { words: retained.length, cues: cues.length };
}

function singleChild(parent, tag) {
  const matches = Array.from(parent.children).filter((child) => child.tagName === tag);
  if (matches.length !== 1) throw new Error(`Invalid FCPXML structure: expected one ${tag} in ${parent.tagName}.`);
  return matches[0];
}

function parseTimeline(xml) {
  // The exporter emits a bare doctype. Never accept entity declarations or external DTDs.
  if (/<!DOCTYPE(?! fcpxml>)|<!ENTITY/u.test(xml)) throw new Error("Unsupported FCPXML doctype.");
  let root;
  try {
    root = new DOMParser({ onError: onWarningStopParsing }).parseFromString(xml, "application/xml").documentElement;
  } catch (error) {
    throw new Error("Malformed FCPXML document.", { cause: error });
  }
  if (root.tagName !== "fcpxml" || root.getAttribute("version") !== "1.10") throw new Error("Unsupported FCPXML document.");
  const resources = singleChild(root, "resources");
  const asset = singleChild(resources, "asset");
  const sequence = ["library", "event", "project", "sequence"].reduce(singleChild, root);
  const clips = Array.from(singleChild(sequence, "spine").children);
  const formats = Array.from(resources.children).filter((node) => node.tagName === "format");
  const formatFor = (element) => {
    const ref = element.getAttribute("format");
    const matches = formats.filter((format) => format.getAttribute("id") === ref);
    if (!ref || matches.length !== 1 || ref === asset.getAttribute("id")) throw new Error("Invalid FCPXML format reference.");
    return matches[0];
  };
  return { asset, sequence, clips, sequenceFormat: formatFor(sequence), assetFormat: formatFor(asset) };
}

export async function verifyFcpXml(resolveXmlPath, plan, hostSourcePath, timelineFrames, bundleXmlPath, probe) {
  const xml = await readFile(resolveXmlPath ?? bundleXmlPath, "utf8");
  const { asset, sequence, clips, sequenceFormat, assetFormat } = parseTimeline(xml);
  const media = singleChild(asset, "media-rep");
  if (!asset.getAttribute("id") || media.getAttribute("kind") !== "original-media"
    || media.getAttribute("src") !== pathToFileURL(hostSourcePath).href) {
    throw new Error("FCPXML does not identify the job's source media.");
  }
  const [rateNumerator, rateDenominator = "1"] = plan.timeline_timebase.split("/");
  const matchesFrames = (value, frames) => {
    const match = value?.match(/^(\d+)(?:\/(\d+))?s$/u);
    if (!match || (match[2] && BigInt(match[2]) === 0n)) return false;
    return BigInt(match[1]) * BigInt(rateNumerator) === BigInt(frames) * BigInt(match[2] || "1") * BigInt(rateDenominator);
  };
  for (const format of [sequenceFormat, assetFormat]) {
    if (!matchesFrames(format.getAttribute("frameDuration"), 1)) throw new Error("FCPXML frame rate differs from the edit plan.");
  }
  if (probe) {
    const matchesSize = (format, size) => format.getAttribute("width") === String(size.width)
      && format.getAttribute("height") === String(size.height);
    if (!matchesSize(sequenceFormat, displayDimensions(probe.video)) || !matchesSize(assetFormat, probe.video)) {
      throw new Error("FCPXML dimensions differ from the source or its display orientation.");
    }
    if (!matchesFrames(asset.getAttribute("duration"), sourceFrameCount(probe))) throw new Error("FCPXML asset duration differs from the source.");
  }
  if (clips.length !== plan.segments.length || !matchesFrames(sequence.getAttribute("duration"), timelineFrames)
    || clips.some((clip, index) => {
      const segment = plan.segments[index];
      return clip.tagName !== "asset-clip" || clip.getAttribute("ref") !== asset.getAttribute("id")
        || !matchesFrames(clip.getAttribute("start"), segment.source_start_frame)
        || !matchesFrames(clip.getAttribute("offset"), segment.timeline_start_frame)
        || !matchesFrames(clip.getAttribute("duration"), segment.source_end_frame - segment.source_start_frame);
    })) {
    throw new Error("FCPXML clip ranges or timeline duration differ from the saved edit plan.");
  }
  for (const [index, clip] of clips.entries()) {
    const children = Array.from(clip.children);
    const scale = plan.segments[index].framing.scale;
    if (scale !== 1) {
      const transform = children.shift();
      if (transform?.tagName !== "adjust-transform" || transform.getAttribute("scale") !== `${scale} ${scale}`) {
        throw new Error(`FCPXML framing differs on clip ${index + 1}.`);
      }
    }
    const chapters = (plan.chapters || []).filter((chapter) => chapter.segment_index === index);
    if (children.length !== chapters.length || children.some((marker, i) => marker.tagName !== "chapter-marker"
      || marker.getAttribute("value") !== chapters[i].title
      || !matchesFrames(marker.getAttribute("start"), chapters[i].source_frame)
      || !matchesFrames(marker.getAttribute("duration"), 1))) {
      throw new Error(`FCPXML chapter markers or unexpected adjustments differ on clip ${index + 1}.`);
    }
  }
  if (resolveXmlPath && bundleXmlPath && await readFile(bundleXmlPath, "utf8") !== xml) {
    throw new Error("Final Cut Pro bundle differs from the verified FCPXML timeline.");
  }
  return {
    clips: clips.length,
    ...(resolveXmlPath && { imported_into_resolve: false }),
    ...(bundleXmlPath && { imported_into_final_cut_pro: false }),
  };
}

export function verifyResolveSnapshot(result, plan, frameRate) {
  const snapshot = result.timeline_snapshot;
  const origin = snapshot?.start_frame;
  const actualRate = Number(String(snapshot?.frame_rate).split(" ")[0]);
  if (!Number.isSafeInteger(origin) || !Number.isFinite(actualRate) || Math.abs(actualRate - frameRate) > 0.005
    || !Array.isArray(snapshot.items) || !result.source_path) {
    throw new Error("Resolve returned an incomplete snapshot or a different frame rate.");
  }
  for (const track of ["video", "audio"]) {
    const items = snapshot.items.filter((item) => item.track_type === track).sort((a, b) => a.start_frame - b.start_frame);
    if (items.length !== plan.segments.length) throw new Error(`Resolve ${track} clip count differs from the saved edit plan.`);
    for (const [index, item] of items.entries()) {
      const segment = plan.segments[index];
      const duration = segment.source_end_frame - segment.source_start_frame;
      const offset = item.start_frame - origin;
      const sourceEnd = item.source_end_frame;
      const timelineEnd = item.end_frame - item.start_frame;
      if (item.source_path !== result.source_path || offset !== segment.timeline_start_frame
        || item.duration_frames !== duration || (timelineEnd !== duration && timelineEnd !== duration - 1)
        || item.source_start_frame !== segment.source_start_frame
        || (sourceEnd !== segment.source_end_frame && sourceEnd !== segment.source_end_frame - 1)) {
        throw new Error(`Resolve ${track} clip ${index + 1} differs from the saved edit plan. Restore the generated timeline or use replan to start a new revision.`);
      }
    }
  }
  return { segments: plan.segments.length, frame_rate: actualRate };
}

export async function verifyRender(path, {
  frames, frame_rate: fps, original_picture_seconds: sourceDuration, covers_whole_picture: coversWholePicture,
}) {
  const media = await probeMedia(path);
  const expected = frames / fps;
  const actual = sourceDuration ? media.video.duration_s : media.format.duration_s;
  const tolerance = sourceDuration ? 1 / fps + 1e-7 : Math.max(0.1, 2 / fps);
  if (!(actual > 0) || Math.abs(actual - expected) > tolerance) {
    throw new Error(`Render duration differs from the saved edit plan (expected ${expected.toFixed(3)}s, found ${actual.toFixed(3)}s).`);
  }
  if (coversWholePicture && Math.abs(actual - sourceDuration) > tolerance) {
    throw new Error("Render does not cover the original picture within one frame.");
  }
  return { duration_seconds: actual, expected_duration_seconds: expected, streams: ["video", "audio"] };
}

export async function verifyProjectExport(path) {
  const info = await stat(path);
  if (!info.isFile() || !info.size) throw new Error("Resolve did not create a readable project export.");
  return { bytes: info.size };
}

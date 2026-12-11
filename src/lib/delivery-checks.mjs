import { readFile, stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import { sourceFrameCount, sourceRangeToFrames } from "./plan.mjs";
import { probeMedia } from "./probe.mjs";
import { parseRational, writeJson } from "./runtime.mjs";

export function trackDeliveryChecks(reportPath, jobId) {
  const report = { schema_version: "1.0", job_id: jobId, status: "pending", checks: [] };
  return {
    async check(name, verify) {
      let details;
      try {
        details = await verify();
      } catch (error) {
        report.status = "failed";
        report.checks.push({ name, status: "failed", message: error.message.slice(0, 500) });
        await writeJson(reportPath, report);
        throw error;
      }
      report.checks.push({ name, status: "passed", ...details });
      await writeJson(reportPath, report);
      return details;
    },
    async finish() {
      report.status = "passed";
      await writeJson(reportPath, report);
    },
  };
}

export function verifyEditPlan(plan, probe, sourceTiming) {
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
      if (!Number.isFinite(requestedStart) || !Number.isFinite(requestedEnd) || requestedStart < 0
        || requestedEnd / 1000 > duration + frameTolerance || requestedEndSeconds <= requestedStartSeconds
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

export function verifyReviewCoverage(plan, reviewRanges, probe) {
  const uniqueRanges = new Map(reviewRanges.map((range) => [`${range.start_ms}:${range.end_ms}`, range]));
  for (const range of uniqueRanges.values()) {
    const { start_frame: start, end_frame: end } = sourceRangeToFrames(range, probe);
    let nextRequired = start;
    for (const segment of plan.segments) {
      if (nextRequired >= end || segment.source_start_frame > nextRequired) break;
      nextRequired = Math.max(nextRequired, segment.source_end_frame);
    }
    if (nextRequired < end) {
      throw new Error(`Saved edit plan omits review footage at ${range.start_ms}–${range.end_ms} ms (missing source frame ${nextRequired}). Use replan to create a safe revision.`);
    }
  }
  return { review_ranges: uniqueRanges.size };
}

// The serializer writes a restricted FCPXML layout. Check the actual file's media URL and clip timing.
export async function verifyFcpXml(path, plan, hostSourcePath, timelineFrames) {
  const xml = await readFile(path, "utf8");
  const [, asset = "", mediaElements = ""] = xml.match(/(<asset\s[^>]*>)([\s\S]*?)<\/asset>/u) || [];
  const media = mediaElements.match(/<media-rep\s[^>]*>/u)?.[0] || "";
  const sourceUrl = pathToFileURL(hostSourcePath).href;
  const serializedUrl = sourceUrl.replaceAll("&", "&amp;").replaceAll("'", "&apos;");
  if (!xml.includes('<fcpxml version="1.10">') || !xml.trimEnd().endsWith("</fcpxml>")
    || attribute(media, "kind") !== "original-media" || attribute(media, "src") !== serializedUrl) {
    throw new Error("FCPXML does not identify the job's source media.");
  }
  const [rateNumerator, rateDenominator = "1"] = plan.timeline_timebase.split("/");
  const matchesFrames = (value, frames) => {
    const match = value?.match(/^(\d+)(?:\/(\d+))?s$/u);
    if (!match || (match[2] && BigInt(match[2]) === 0n)) return false;
    return BigInt(match[1]) * BigInt(rateNumerator) === BigInt(frames) * BigInt(match[2] || "1") * BigInt(rateDenominator);
  };
  const sequence = xml.match(/<sequence\s[^>]*>/u)?.[0] || "";
  const clips = [...xml.matchAll(/<asset-clip\s[^>]*>/gu)].map(([tag]) => tag);
  if (clips.length !== plan.segments.length || !matchesFrames(attribute(sequence, "duration"), timelineFrames)
    || clips.some((clip, index) => {
      const segment = plan.segments[index];
      return attribute(clip, "ref") !== attribute(asset, "id")
        || !matchesFrames(attribute(clip, "start"), segment.source_start_frame)
        || !matchesFrames(attribute(clip, "offset"), segment.timeline_start_frame)
        || !matchesFrames(attribute(clip, "duration"), segment.source_end_frame - segment.source_start_frame);
    })) {
    throw new Error("FCPXML clip ranges or timeline duration differ from the saved edit plan.");
  }
  return { clips: clips.length, imported_into_resolve: false };
}

function attribute(tag, name) {
  return tag.match(new RegExp(`\\s${name}="([^"]*)"`, "u"))?.[1];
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

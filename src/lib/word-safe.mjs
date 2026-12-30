import { parseRational } from "./runtime.mjs";

const FRAME_EPSILON = 1e-7;

export function wordMilliseconds({ start_s, end_s }) {
  const start_ms = Math.round(start_s * 1000);
  return { start_ms, end_ms: Math.max(start_ms + 1, Math.round(end_s * 1000)) };
}

function wordFrames(word, video, fps = video.fps) {
  const start_frame = Math.floor(word.start_s * fps + FRAME_EPSILON);
  const end_frame = Math.max(start_frame + 1, Math.ceil(word.end_s * fps - FRAME_EPSILON));
  // The final physical frame includes any tail rounded up to a container tick.
  const { frames, presentation_duration_s } = video;
  if (frames > 0 && end_frame === frames + 1 && word.end_s <= presentation_duration_s
    && presentation_duration_s <= frames / fps + parseRational(video.time_base) + FRAME_EPSILON / fps) {
    return { start_frame: Math.min(start_frame, frames - 1), end_frame: frames };
  }
  return { start_frame, end_frame };
}

function overlaps(left, right) {
  return left.start_frame < right.end_frame && right.start_frame < left.end_frame;
}

function contains(outer, inner) {
  return outer.start_frame <= inner.start_frame && inner.end_frame <= outer.end_frame;
}

export function mergeFrameIntervals(intervals) {
  const merged = [];
  for (const interval of [...intervals].sort((a, b) => a.start_frame - b.start_frame)) {
    const last = merged.at(-1);
    if (last && last.end_frame >= interval.start_frame) {
      last.end_frame = Math.max(last.end_frame, interval.end_frame);
    } else {
      merged.push({ ...interval });
    }
  }
  return merged;
}

// The blockers are in source order. Keep any part of the interval outside them.
export function subtractFrameIntervals(interval, blockers) {
  const pieces = [];
  let start_frame = interval.start_frame;
  for (const blocker of blockers) {
    if (blocker.end_frame <= start_frame) continue;
    if (blocker.start_frame >= interval.end_frame) break;
    if (blocker.start_frame > start_frame) pieces.push({ start_frame, end_frame: blocker.start_frame });
    start_frame = blocker.end_frame;
  }
  if (start_frame < interval.end_frame) pieces.push({ start_frame, end_frame: interval.end_frame });
  return pieces;
}

export function wordSafeRemovalFrames(proposals, reviewFrames, transcript, video, frameLimit, handleFrames = 2, events = []) {
  const words = transcript.words.map((word) => ({ word, ...wordFrames(word, video), removable: false }));
  const candidates = proposals.map((proposal) => {
    let { start_frame, end_frame } = proposal;
    const pause = proposal.reason_code === "excessive_dead_air";
    const authorized = [];
    for (const timing of pause ? [] : words) {
      const { id } = timing.word;
      if (proposal.removable_word_ids && !proposal.removable_word_ids.includes(id)) continue;
      const { start_ms: startMs, end_ms: endMs } = wordMilliseconds(timing.word);
      // Authorization uses the token timestamps shown to the editor; frame protection uses exact source timing.
      if (proposal.start_ms > startMs || proposal.end_ms < endMs) continue;
      authorized.push(timing);
      start_frame = Math.min(start_frame, timing.start_frame);
      end_frame = Math.max(end_frame, timing.end_frame);
    }
    const candidate = { start_frame: Math.max(0, start_frame), end_frame: Math.min(frameLimit, end_frame) };
    // Filler and repetition proposals can grow by a frame beyond their
    // rounded token times. Test before granting permission to remove words.
    if ((pause || proposal.removable_word_ids) && events.some((event) => overlaps(candidate, event))) {
      return { start_frame: candidate.start_frame, end_frame: candidate.start_frame, event_protected: true };
    }
    for (const timing of authorized) timing.removable = true;
    return candidate;
  });
  const reviews = mergeFrameIntervals(reviewFrames);
  const allowed = mergeFrameIntervals(candidates.flatMap((interval) => subtractFrameIntervals(interval, reviews)));

  // A single kept word protects every word that shares any of its frames, directly or through another word.
  const groups = [];
  for (const word of words.sort((left, right) => left.start_frame - right.start_frame)) {
    const keep = !word.removable || !allowed.some((interval) => contains(interval, word));
    const previous = groups.at(-1);
    if (previous && overlaps(previous, word)) {
      previous.end_frame = Math.max(previous.end_frame, word.end_frame);
      previous.keep ||= keep;
    } else {
      groups.push({ start_frame: word.start_frame, end_frame: word.end_frame, keep });
    }
  }
  const blockers = mergeFrameIntervals([...reviews, ...groups.filter(({ keep }) => keep)]);
  // Reserve up to two spare picture frames around retained speech on broad
  // omissions. Stop at the next word, even if it is marked for removal.
  const handles = groups.flatMap((group, i) => group.keep ? [{
    start_frame: Math.max(groups[i - 1]?.end_frame ?? 0, group.start_frame - handleFrames),
    end_frame: Math.min(groups[i + 1]?.start_frame ?? frameLimit, group.end_frame + handleFrames),
  }] : []);
  const paddedBlockers = mergeFrameIntervals([...reviews, ...handles]);
  const unpadded = candidates.map((interval) => subtractFrameIntervals(interval, blockers));
  const safe = candidates.map((interval, i) => proposals[i].reason_code === "editorial_not_selected"
    ? subtractFrameIntervals(interval, paddedBlockers) : unpadded[i]);
  return { candidates, allowed: safe, unpadded };
}

function contiguousSegments(segments) {
  const runs = [];
  for (const segment of segments) {
    const previous = runs.at(-1);
    if (previous?.end_frame === segment.source_start_frame
      && previous.timeline_start + previous.end_frame - previous.start_frame === segment.timeline_start_frame) {
      previous.end_frame = segment.source_end_frame;
    } else {
      runs.push({
        start_frame: segment.source_start_frame,
        end_frame: segment.source_end_frame,
        timeline_start: segment.timeline_start_frame,
      });
    }
  }
  return runs;
}

export function classifySourceWords(transcript, editPlan, probe) {
  const fps = parseRational(editPlan.source_timebase || probe.video.fps_expression) || probe.video.fps;
  const runs = contiguousSegments(editPlan.segments);
  return transcript.words.map((word) => {
    const frames = wordFrames(word, probe.video, fps);
    const run = runs.find((candidate) => overlaps(candidate, frames));
    if (!run) return { word, status: "removed" };
    if (!contains(run, frames)) return { word, status: "partial" };
    const offset = run.timeline_start - run.start_frame;
    return { word, status: "kept", start_frame: frames.start_frame + offset, end_frame: frames.end_frame + offset };
  });
}

export function assertWholeWords(classified) {
  const partial = classified.find(({ status }) => status === "partial");
  if (partial) {
    const { id, start_s, end_s } = partial.word;
    throw new Error(`Cut crosses a partially kept source word ${id} at ${start_s * 1000}–${end_s * 1000} ms. Use replan to create a safe revision.`);
  }
}

export function keptTranscriptWords(transcript, editPlan, probe) {
  const classified = classifySourceWords(transcript, editPlan, probe);
  assertWholeWords(classified);
  return classified.filter(({ status }) => status === "kept").map(({ word }) => word);
}

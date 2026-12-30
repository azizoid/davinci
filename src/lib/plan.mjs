import { tightenPauses } from "./pacing.mjs";
import { parseRational } from "./runtime.mjs";
import { assertWholeWords, classifySourceWords, keptTranscriptWords, mergeFrameIntervals, subtractFrameIntervals, wordMilliseconds, wordSafeRemovalFrames } from "./word-safe.mjs";

const FILLERS = new Set(["um", "uh", "uhm", "hmm", "hm", "er", "erm", "ah", "agh"]);
const CUTTABLE_FILLERS = new Set(["um", "uh", "uhm", "hmm", "hm", "er", "erm"]);

function cleanWord(text) {
  return text.toLowerCase().replaceAll(/^[^\p{Letter}\p{Number}]+|[^\p{Letter}\p{Number}]+$/gu, "");
}

function coordinates(startMs, endMs, probe) {
  const fps = probe.video.fps;
  const sampleRate = probe.audio.sample_rate;
  return {
    start_ms: startMs,
    end_ms: endMs,
    start_frame: Math.max(0, Math.floor((startMs / 1000) * fps + 1e-7)),
    end_frame: Math.max(1, Math.ceil((endMs / 1000) * fps - 1e-7)),
    start_sample: Math.max(0, Math.floor((startMs / 1000) * sampleRate)),
    end_sample: Math.max(1, Math.ceil((endMs / 1000) * sampleRate)),
  };
}

export function buildPauseCandidates(transcript) {
  const gaps = [];
  for (const [index, word] of transcript.words.entries()) {
    const nextWord = transcript.words[index + 1];
    if (!nextWord || nextWord.start_s <= word.end_s) continue;
    const startMs = wordMilliseconds(word).end_ms;
    const endMs = wordMilliseconds(nextWord).start_ms;
    if (endMs <= startMs) continue;
    gaps.push({
      id: `pause-${String(index + 1).padStart(6, "0")}`,
      start_ms: startMs,
      end_ms: endMs,
      start_s: word.end_s,
      end_s: nextWord.start_s,
      word_ids: [word.id, nextWord.id],
    });
  }
  return gaps;
}

export function buildObservations(transcript, probe, pauseEvidence = []) {
  const words = transcript.words;
  const pauseDurations = words.slice(1).map((word, index) =>
    Math.max(0, Math.round((word.start_s - words[index].end_s) * 1000)),
  ).filter((duration) => duration <= 2500);
  const sortedPauses = [...pauseDurations].sort((left, right) => left - right);
  const percentile = (fraction) => sortedPauses.length
    ? sortedPauses[Math.min(sortedPauses.length - 1, Math.floor((sortedPauses.length - 1) * fraction))]
    : 250;
  const typicalPauseMs = Math.min(700, percentile(0.5));
  const longPauseThresholdMs = Math.max(1500, typicalPauseMs * 3.5, percentile(0.9) * 1.8);
  const phraseGapThresholdMs = Math.max(1200, typicalPauseMs * 3, percentile(0.9) * 1.5);
  const observations = [];
  const audioEvents = (transcript.timing_markers || []).filter((marker) => marker.type === "audio_event")
    .map((marker, index) => {
      const id = `audio-event-${String(index + 1).padStart(6, "0")}`;
      const startMs = Math.floor(marker.start_s * 1000 + 1e-7);
      const endMs = Math.max(startMs + 1, Math.ceil(marker.end_s * 1000 - 1e-7));
      return { id, ...coordinates(startMs, endMs, probe), types: ["audio_event"], text: marker.text, evidence: [id] };
    });
  const gapByWord = new Map(buildPauseCandidates(transcript).map((gap) => [gap.word_ids[0], gap]));
  const evidenceByGap = new Map(pauseEvidence.map((evidence) => [evidence.id, evidence]));
  let observationIndex = 1;
  const nextId = () => `observation-${String(observationIndex++).padStart(6, "0")}`;

  for (const [index, word] of words.entries()) {
    const { start_ms: startMs, end_ms: endMs } = wordMilliseconds(word);
    const normalized = cleanWord(word.text);
    const types = ["speech"];
    if (FILLERS.has(normalized)) types.push("filler", "hesitation");

    observations.push({
      id: nextId(),
      ...coordinates(startMs, endMs, probe),
      types,
      text: word.text,
      confidence: word.confidence,
      evidence: [word.id],
    });

    const nextWord = words[index + 1];
    if (!nextWord) continue;
    const handoff = word.speaker_id != null && nextWord.speaker_id != null && word.speaker_id !== nextWord.speaker_id;
    const gap = gapByWord.get(word.id);
    if (gap) {
      const evidenceId = `pcm-${gap.id}`;
      const measurement = evidenceByGap.get(gap.id);
      const verified = measurement?.clock_verified === true && measurement.start_ms === gap.start_ms && measurement.end_ms === gap.end_ms;
      const activity = verified ? measurement.activity_windows : [];
      const events = audioEvents.filter((event) => event.start_ms < gap.end_ms && event.end_ms > gap.start_ms);
      const duration = gap.end_ms - gap.start_ms;
      const protection = [];
      if (handoff) protection.push("speaker_handoff");
      if (events.length) protection.push("audio_event");
      if (activity.length) protection.push("audible_activity");
      if (!verified) protection.push("unknown_audio");
      if (duration < longPauseThresholdMs) protection.push("ordinary_cadence");
      observations.push({
        id: gap.id,
        ...coordinates(gap.start_ms, gap.end_ms, probe),
        types: ["pause_candidate", ...(verified && !activity.length && !events.length && !handoff && duration >= phraseGapThresholdMs ? ["silence"] : [])],
        text: null,
        evidence: [...gap.word_ids, evidenceId, ...events.map((event) => event.id)],
        pause_evidence: {
          id: evidenceId,
          clock_verified: verified,
          peak_level_dbfs: verified ? measurement.peak_level_dbfs : null,
          activity_windows: activity,
          activity_levels: verified ? measurement.activity_levels : undefined,
        },
        protection_reasons: protection,
      });
    }

    if (!handoff && cleanWord(word.text) === cleanWord(nextWord.text) && normalized.length > 1) {
      const { start_ms: repeatStart, end_ms: repeatEnd } = wordMilliseconds(nextWord);
      observations.push({
        id: nextId(),
        ...coordinates(repeatStart, repeatEnd, probe),
        types: ["repetition"],
        text: nextWord.text,
        confidence: 0.8,
        evidence: [word.id, nextWord.id],
      });
    }
  }

  return {
    schema_version: "1.0",
    source_id: "source-001",
    timebase: {
      timestamp_unit: "milliseconds",
      interval_semantics: "half_open",
      source_video_fps: probe.video.fps_expression,
      source_audio_sample_rate: probe.audio.sample_rate,
    },
    cadence: {
      typical_pause_ms: typicalPauseMs,
      upper_normal_pause_ms: percentile(0.9),
      phrase_gap_threshold_ms: phraseGapThresholdMs,
      excessive_pause_threshold_ms: longPauseThresholdMs,
      sample_count: pauseDurations.length,
    },
    observations: [...observations, ...audioEvents].sort((a, b) => a.start_ms - b.start_ms),
  };
}

function mergeIntervals(intervals) {
  const sorted = [...intervals].sort((a, b) => a.start_ms - b.start_ms);
  const merged = [];
  for (const interval of sorted) {
    const previous = merged.at(-1);
    if (previous && interval.start_ms <= previous.end_ms) {
      previous.end_ms = Math.max(previous.end_ms, interval.end_ms);
    } else {
      merged.push({ ...interval });
    }
  }
  return merged;
}

function complementIntervals(keptIntervals, durationMs) {
  const result = [];
  let cursor = 0;
  for (const kept of mergeIntervals(keptIntervals)) {
    if (kept.start_ms > cursor) result.push({ start_ms: cursor, end_ms: kept.start_ms });
    cursor = Math.max(cursor, kept.end_ms);
  }
  if (cursor < durationMs) result.push({ start_ms: cursor, end_ms: durationMs });
  return result;
}

function buildRemovalDecisions(observationSet, { allowSpeechCleanup = true } = {}) {
  const observations = observationSet.observations;
  const naturalPauseMs = observationSet.cadence?.typical_pause_ms ?? 300;
  const longPauseThresholdMs = observationSet.cadence?.excessive_pause_threshold_ms ?? 1800;
  const decisions = [];
  for (const [index, observation] of observations.entries()) {
    const [type] = observation.types.filter((value) => value !== "speech");
    if (type === "filler" && allowSpeechCleanup) {
      const normalized = cleanWord(observation.text || "");
      if (!CUTTABLE_FILLERS.has(normalized)) continue;
      const previousSpeech = observations
        .slice(0, index)
        .reverse()
        .find((candidate) => candidate.types.includes("speech"));
      const pauseStart = previousSpeech?.end_ms ?? observation.start_ms;
      const precedingPauseMs = Math.max(0, observation.start_ms - pauseStart);
      const precedingGap = observations.find((candidate) => candidate.types.includes("pause_candidate")
        && candidate.start_ms === pauseStart && candidate.end_ms === observation.start_ms);
      const startsAfterPause = precedingPauseMs > naturalPauseMs * 1.5 && precedingGap?.pause_evidence.clock_verified
        && !precedingGap.protection_reasons.some((reason) => reason === "audio_event" || reason === "audible_activity" || reason === "speaker_handoff");
      const startMs = startsAfterPause
        ? Math.max(pauseStart, observation.start_ms - naturalPauseMs)
        : observation.start_ms;
      decisions.push({
        id: `decision-${String(decisions.length + 1).padStart(6, "0")}`,
        source_id: "source-001",
        start_ms: startMs,
        end_ms: observation.end_ms,
        action: "remove",
        reason_code: "non_semantic_filler",
        reason: startsAfterPause
          ? "Remove a requested hesitation token and its preceding search pause without changing the sentence meaning."
          : "Remove a requested non-semantic hesitation token without changing the sentence meaning.",
        confidence: observation.confidence ?? 0.8,
        observation_ids: startsAfterPause ? [precedingGap.id, observation.id] : [observation.id],
        removable_word_ids: observation.evidence,
      });
      continue;
    }

    if (type === "repetition" && allowSpeechCleanup) {
      decisions.push({
        id: `decision-${String(decisions.length + 1).padStart(6, "0")}`,
        source_id: "source-001",
        start_ms: observation.start_ms,
        end_ms: observation.end_ms,
        action: "remove",
        reason_code: "accidental_repetition",
        reason: "Remove an immediately repeated word when the repetition is not semantic.",
        confidence: observation.confidence ?? 0.8,
        observation_ids: [observation.id],
        removable_word_ids: [observation.evidence.at(-1)],
      });
    }

    if (type === "pause_candidate" && observation.pause_evidence?.clock_verified && !observation.protection_reasons.length
      && observation.end_ms - observation.start_ms >= longPauseThresholdMs) {
      const keepAroundCutMs = Math.min(700, Math.max(400, naturalPauseMs * 2));
      const start = observation.start_ms + keepAroundCutMs;
      const end = observation.end_ms - keepAroundCutMs;
      if (end > start) {
        decisions.push({
          id: `decision-${String(decisions.length + 1).padStart(6, "0")}`,
          source_id: "source-001",
          start_ms: start,
          end_ms: end,
          action: "remove",
          reason_code: "excessive_dead_air",
          reason: "Shorten a long pause while retaining natural entry and exit cadence.",
          confidence: 0.85,
          observation_ids: [observation.id],
        });
      }
    }
  }
  return decisions;
}

export function sourceFrameCount(probe) {
  if (Number.isSafeInteger(probe.video.frames) && probe.video.frames > 0) return probe.video.frames;
  const duration = probe.video.duration_s > 0 ? probe.video.duration_s : probe.format.duration_s;
  return Math.ceil(duration * probe.video.fps - 1e-7);
}

export function pictureDurationSeconds(probe) {
  return probe.video.presentation_duration_s ?? probe.format.duration_s;
}

export function sourceRangeToFrames(range, probe, { inward = false } = {}) {
  const { fps } = probe.video;
  const limit = sourceFrameCount(probe);
  const clamp = (frame) => Math.min(limit, Math.max(0, frame));
  const start = range.start_ms * fps / 1000;
  const end = range.end_ms * fps / 1000;
  return {
    start_frame: clamp(inward ? Math.ceil(start - 1e-7) : Math.floor(start + 1e-7)),
    end_frame: clamp(inward ? Math.floor(end + 1e-7) : Math.ceil(end - 1e-7)),
  };
}

function resolveRemovalProposals(proposals, reviewFrames, transcript, probe, frameLimit, handleFrames) {
  const decisions = [];
  const skipped = [];
  let removals = [];
  const toMs = (frame) => frame * 1000 / probe.video.fps;
  const reviews = mergeFrameIntervals(reviewFrames);
  const inwardProposals = proposals.map((proposal) => ({
    ...proposal, ...sourceRangeToFrames(proposal, probe, { inward: true }),
  }));
  const { candidates, allowed, unpadded } = wordSafeRemovalFrames(inwardProposals, reviews, transcript, probe.video, frameLimit, handleFrames);
  const duration = (ranges) => ranges.reduce((total, part) => total + Math.max(0, part.end_frame - part.start_frame), 0);
  for (const [proposalIndex, { removable_word_ids, ...proposal }] of proposals.entries()) {
    const original = candidates[proposalIndex];
    const afterReview = subtractFrameIntervals(original, reviews);
    const afterWords = allowed[proposalIndex];
    const effective = afterWords.flatMap((part) => subtractFrameIntervals(part, removals));
    const adjustmentReasons = [];
    if (duration(afterReview) < duration([original])) adjustmentReasons.push("review_protection");
    if (duration(unpadded[proposalIndex]) < duration(afterReview)) adjustmentReasons.push("word_boundary");
    if (duration(afterWords) < duration(unpadded[proposalIndex])) adjustmentReasons.push("speech_handle");
    if (duration(effective) < duration(afterWords)) adjustmentReasons.push("already_selected_for_removal");
    if (duration([original]) && (Math.abs(toMs(original.start_frame) - proposal.start_ms) > 1e-7
      || Math.abs(toMs(original.end_frame) - proposal.end_ms) > 1e-7)) adjustmentReasons.push("frame_boundary");
    const evidence = { start_ms: proposal.start_ms, end_ms: proposal.end_ms, reason: proposal.reason };
    if (!effective.some((part) => part.end_frame > part.start_frame)) {
      skipped.push({
        proposal_id: proposal.id,
        ...(adjustmentReasons.includes("word_boundary") && { review_recommended: true }),
        reason_code: proposal.reason_code,
        proposal: evidence,
        observation_ids: proposal.observation_ids,
        adjustment_reasons: adjustmentReasons.length ? adjustmentReasons : ["no_complete_source_frame"],
      });
      continue;
    }
    removals = mergeFrameIntervals([...removals, ...effective]);
    for (const [index, part] of effective.entries()) {
      decisions.push({
        ...proposal,
        id: index === 0 ? proposal.id : `${proposal.id}-${index + 1}`,
        ...part,
        start_ms: Math.round(toMs(part.start_frame)),
        end_ms: Math.round(toMs(part.end_frame)),
        proposal: evidence,
        adjustment_reasons: adjustmentReasons,
      });
    }
  }
  return { decisions, skipped, removals };
}

export function buildEditPlan(transcript, observations, probe, identifiers, editorialPlan = null) {
  const frameLimit = sourceFrameCount(probe);
  const toMs = (frame) => Math.round(frame * 1000 / probe.video.fps);
  const durationMs = Math.max(Math.ceil(pictureDurationSeconds(probe) * 1000), Math.ceil(frameLimit * 1000 / probe.video.fps));
  const reviewRanges = editorialPlan?.review_ranges || [];
  const protectedRanges = editorialPlan?.protected_ranges || [];
  const reviewFrames = [...reviewRanges, ...protectedRanges].map((range) => sourceRangeToFrames(range, probe));
  const editorialMetadata = editorialPlan ? {
    summary: editorialPlan.summary,
    warnings: editorialPlan.warnings,
    provider: editorialPlan.provider,
    model: editorialPlan.model,
    review_ranges: reviewRanges,
  } : null;
  const omittedRanges = editorialPlan ? complementIntervals(editorialPlan.keep_ranges, durationMs) : [];
  const omittedDecisions = omittedRanges.map((range, index) => ({
    id: `decision-editorial-omission-${String(index + 1).padStart(6, "0")}`,
    source_id: "source-001",
    ...range,
    action: "remove",
    reason_code: "editorial_not_selected",
    reason: "Omit a source range that does not advance the strongest coherent narrative.",
    confidence: 0.8,
    observation_ids: [],
  }));
  const explicitDecisions = (editorialPlan?.remove_ranges || []).map((range, index) => ({
    id: `decision-editorial-remove-${String(index + 1).padStart(6, "0")}`,
    source_id: "source-001",
    ...range,
    action: "remove",
    reason_code: "editorial_content_cleanup",
    observation_ids: range.phrase_ids || [],
  }));
  const reviewDecisions = reviewRanges.map((range, index) => ({
    id: `decision-editorial-review-${String(index + 1).padStart(6, "0")}`,
    source_id: "source-001",
    ...range,
    action: "review",
    reason_code: "meaning_uncertain_preserve",
    reason: `Preserve this passage in the timeline for human review: ${range.reason}`,
    observation_ids: range.phrase_ids || [],
  }));
  const tight = identifiers.pacing === "tight";
  const events = observations.observations.filter((item) => item.types.includes("audio_event"));
  const heuristic = buildRemovalDecisions(observations, { allowSpeechCleanup: !editorialPlan })
    .filter((decision) => !tight || decision.reason_code !== "excessive_dead_air")
    .filter((decision) => {
      // A tagged reaction can share a frame with a filler or repetition.
      const frames = sourceRangeToFrames(decision, probe);
      return !events.some((event) => event.start_frame < frames.end_frame && event.end_frame > frames.start_frame);
    });
  const proposals = [...omittedDecisions, ...explicitDecisions, ...heuristic];
  const handleFrames = identifiers.handleFrames ?? 2;
  if (![0, 2].includes(handleFrames)) throw new Error("Unsupported speech handle length in the saved plan.");
  const { decisions, skipped, removals } = resolveRemovalProposals(proposals, reviewFrames, transcript, probe, frameLimit, handleFrames);
  const sourceRanges = subtractFrameIntervals({ start_frame: 0, end_frame: frameLimit }, removals);

  const { parts, cuts } = tight
    ? tightenPauses(sourceRanges, observations, reviewFrames, transcript, probe.video.fps)
    : { parts: sourceRanges, cuts: [] };
  for (const { start_frame, end_frame, gap_id } of cuts) {
    decisions.push({
      id: `decision-${gap_id}`, action: "remove", reason_code: "tighten_pause", source_id: "source-001",
      start_frame, end_frame, start_ms: toMs(start_frame), end_ms: toMs(end_frame),
      reason: "Shorten a measured quiet gap between kept words.", observation_ids: [gap_id], confidence: 1,
    });
  }
  const segments = [];
  let timelineStart = 0;
  for (const range of parts) {
    const startMs = toMs(range.start_frame);
    const endMs = toMs(range.end_frame);
    segments.push({
      segment_id: `segment-${String(segments.length + 1).padStart(6, "0")}`,
      decision_id: "decision-keep-source-range",
      source_id: "source-001",
      source_start_frame: range.start_frame,
      source_end_frame: range.end_frame,
      source_start_ms: startMs,
      source_end_ms: endMs,
      audio_start_sample: Math.floor(range.start_frame * probe.audio.sample_rate / probe.video.fps + 1e-7),
      audio_end_sample: Math.ceil(range.end_frame * probe.audio.sample_rate / probe.video.fps - 1e-7),
      timeline_start_frame: timelineStart,
      role: "dialogue",
    });
    timelineStart += range.end_frame - range.start_frame;
  }

  const decisionsWithKeep = [
    {
      id: "decision-keep-source-range",
      source_id: "source-001",
      action: "keep",
      reason_code: "source_grounded_assembly",
      reason: "Keep all source ranges not selected for safe cleanup.",
      confidence: 1,
      observation_ids: [],
    },
    ...decisions,
    ...reviewDecisions,
  ];

  // Choose punch-ins once per editorial shot, never once per pause.
  const shots = sourceRanges.map((range) => ({ source_start_frame: range.start_frame, source_end_frame: range.end_frame }));
  const framing = frameShots(shots, probe.video.fps);
  const editPlan = {
    schema_version: "1.1",
    plan_id: identifiers.jobId,
    source_timebase: probe.video.fps_expression,
    timeline_timebase: probe.video.fps_expression,
    segments,
    chapters: withSourceFrame(mapChapters(editorialPlan?.chapters || [], segments, probe), segments),
    review_ranges: reviewRanges,
    protected_ranges: protectedRanges,
    speech_handle_frames: handleFrames,
    omitted_enhancements: [],
  };
  let shot = 0;
  for (const segment of editPlan.segments) {
    while (framing[shot].source_end_frame <= segment.source_start_frame) shot++;
    segment.framing = framing[shot].framing;
  }
  const keptWords = keptTranscriptWords(transcript, editPlan, probe);
  if (cuts.length) {
    const original = keptTranscriptWords(transcript, { segments: framing }, probe);
    if (original.length !== keptWords.length || original.some((word, i) => word !== keptWords[i])) {
      throw new Error("Pause shortening would change the selected words.");
    }
  }
  return {
    decisionList: {
      schema_version: "1.0",
      decision_pass_id: identifiers.jobId,
      profile: tight ? "tight" : "no-broll-v1",
      decisions: decisionsWithKeep,
      skipped_removals: skipped,
      editorial: editorialMetadata,
    },
    editPlan,
    keptWords,
    removedIntervals: mergeFrameIntervals([...removals, ...cuts]).map((range) => ({ start_ms: toMs(range.start_frame), end_ms: toMs(range.end_frame) })),
  };
}

function frameShots(segments, fps) {
  const minimumDuration = Math.ceil(fps * 3);
  let scale = 1;
  let established = false;
  return segments.map((segment) => {
    if (segment.source_end_frame - segment.source_start_frame >= minimumDuration) {
      if (established) scale = scale === 1 ? 1.15 : 1;
      established = true;
    }
    return { ...segment, framing: { scale } };
  });
}

export function upgradeEditPlan(plan) {
  if (plan.schema_version === "1.1") return plan;
  if (plan.schema_version !== "1.0") throw new Error("Unsupported edit plan version.");
  const segments = frameShots(plan.segments, parseRational(plan.timeline_timebase));
  return { ...plan, schema_version: "1.1", segments, chapters: withSourceFrame(plan.chapters, segments) };
}

function withSourceFrame(chapters, segments) {
  return (chapters || []).map((chapter) => {
    const segment = segments[chapter.segment_index];
    return {
      ...chapter,
      source_frame: segment.source_start_frame + chapter.timeline_start_frame - segment.timeline_start_frame,
    };
  });
}

function mapChapters(chapters, segments, probe) {
  const mapped = [];
  for (const chapter of chapters) {
    const chapterSourceFrame = Math.floor((chapter.start_ms / 1000) * probe.video.fps + 1e-7);
    const segmentIndex = segments.findIndex((candidate) => candidate.source_end_frame > chapterSourceFrame);
    const segment = segments[segmentIndex];
    if (!segment) continue;
    const timelineFrame = segment.timeline_start_frame + Math.max(0, chapterSourceFrame - segment.source_start_frame);
    const last = mapped.at(-1);
    if (last && last.timeline_start_frame === timelineFrame) continue;
    mapped.push({
      title: chapter.title.trim(),
      source_start_ms: chapter.start_ms,
      timeline_start_frame: timelineFrame,
      timeline_start_ms: Math.round((timelineFrame / probe.video.fps) * 1000),
      segment_index: segmentIndex,
      segment_offset_seconds: Math.max(0, (chapterSourceFrame - segment.source_start_frame) / probe.video.fps),
    });
  }
  return mapped;
}

export function buildSrt(transcript, editPlan, probe) {
  const cues = [];
  let current = [];
  let currentStart = null;
  let currentEnd = null;
  const flush = () => {
    if (!current.length || currentStart === null || currentEnd === null) return;
    cues.push({ start: currentStart, end: currentEnd, text: current.join(" ") });
    current = [];
    currentStart = null;
    currentEnd = null;
  };

  const fps = parseRational(editPlan.timeline_timebase || probe.video.fps_expression) || probe.video.fps;
  const classified = classifySourceWords(transcript, editPlan, probe);
  assertWholeWords(classified);
  for (const { word, status, start_frame, end_frame } of classified) {
    if (status === "removed") {
      flush();
      continue;
    }
    const start = start_frame * 1000 / fps;
    const end = end_frame * 1000 / fps;
    const cueBoundary = start - currentEnd > 700 || current.length >= 8 || /[.!?]$/u.test(current.at(-1) || "");
    if (current.length && start >= currentEnd && cueBoundary) flush();
    if (currentStart === null) currentStart = start;
    currentEnd = Math.max(currentEnd ?? end, end);
    current.push(word.text.replaceAll(/\s+/gu, " ").trim());
  }
  flush();

  const formatTime = (milliseconds) => {
    const totalMs = Math.max(0, Math.round(milliseconds));
    const hours = Math.floor(totalMs / 3_600_000);
    const minutes = Math.floor((totalMs % 3_600_000) / 60_000);
    const seconds = Math.floor((totalMs % 60_000) / 1000);
    const ms = totalMs % 1000;
    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
  };

  return cues
    .map((cue, index) => `${index + 1}\n${formatTime(cue.start)} --> ${formatTime(cue.end)}\n${cue.text}\n`)
    .join("\n");
}

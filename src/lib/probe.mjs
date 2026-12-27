import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";

import { alignedAudioFilter, ANALYSIS_SAMPLE_RATE } from "./audio-alignment.mjs";
import { run, parseRational } from "./runtime.mjs";

export { probeAudioAlignment } from "./audio-alignment.mjs";

const STANDARD_RATES = ["24000/1001", "24/1", "25/1", "30000/1001", "30/1", "50/1", "60000/1001", "60/1", "120/1"];

export function displayDimensions({ width, height, rotation = 0 }) {
  return Math.abs(rotation % 180) === 90 ? { width: height, height: width } : { width, height };
}

export async function probeMedia(sourcePath) {
  const { stdout } = await run("ffprobe", [
    "-v",
    "error",
    "-show_streams",
    "-show_format",
    "-print_format",
    "json",
    sourcePath,
  ]);
  const raw = JSON.parse(stdout);
  const video = raw.streams?.find((stream) => stream.codec_type === "video" && !stream.disposition?.attached_pic);
  const audioStreams = (raw.streams || []).filter((stream) => stream.codec_type === "audio").map(audioStream);

  if (!video) throw new Error("The source does not contain a video stream.");
  const { audio_ordinal: audioOrdinal } = selectDialogueTrack(audioStreams);

  return {
    format: {
      filename: raw.format?.filename,
      duration_s: Number(raw.format?.duration ?? video.duration ?? 0),
      start_time_s: Number(raw.format?.start_time ?? 0),
      size_bytes: Number(raw.format?.size ?? 0),
      format_name: raw.format?.format_name,
    },
    video: {
      stream_index: video.index,
      codec: video.codec_name,
      width: Number(video.width),
      height: Number(video.height),
      sample_aspect_ratio: video.sample_aspect_ratio,
      pixel_format: video.pix_fmt,
      alpha_mode: video.tags?.alpha_mode === "1",
      bits_per_raw_sample: Number(video.bits_per_raw_sample) || null,
      color_range: video.color_range,
      color_space: video.color_space,
      color_transfer: video.color_transfer,
      color_primaries: video.color_primaries,
      rotation: video.side_data_list?.find((data) => "rotation" in data)?.rotation ?? 0,
      fps: parseRational(video.r_frame_rate || video.avg_frame_rate),
      fps_expression: video.r_frame_rate || video.avg_frame_rate,
      time_base: video.time_base,
      start_time_s: Number(video.start_time ?? 0),
      duration_s: video.duration ? Number(video.duration) : null,
      frames: video.nb_frames ? Number(video.nb_frames) : null,
    },
    audio: audioStreams[audioOrdinal],
    audio_streams: audioStreams,
  };
}

function audioStream(stream, ordinal) {
  const startTime = Number(stream.start_time ?? 0);
  const endTime = stream.tags?.DURATION?.match(/^(\d+):(\d+):(\d+(?:\.\d+)?)$/u);
  const taggedDuration = endTime
    ? Number(endTime[1]) * 3600 + Number(endTime[2]) * 60 + Number(endTime[3]) - startTime
    : null;
  return {
    stream_index: stream.index,
    audio_ordinal: ordinal,
    is_default: stream.disposition?.default === 1,
    language: stream.tags?.language ?? null,
    title: stream.tags?.title ?? stream.tags?.TITLE ?? null,
    codec: stream.codec_name,
    channels: Number(stream.channels ?? 0),
    channel_layout: stream.channel_layout ?? null,
    sample_format: stream.sample_fmt ?? null,
    sample_rate: Number(stream.sample_rate ?? 48000),
    time_base: stream.time_base,
    start_time_s: startTime,
    duration_s: stream.duration != null ? Number(stream.duration) : taggedDuration,
  };
}

function positiveRational(value) {
  if (!/^[1-9]\d*\/[1-9]\d*$/u.test(value || "")) return null;
  const [numerator, denominator] = value.split("/").map(Number);
  if (![numerator, denominator].every(Number.isSafeInteger)) return null;
  let a = numerator;
  let b = denominator;
  while (b) [a, b] = [b, a % b];
  return `${numerator / a}/${denominator / a}`;
}

function integerField(value) {
  if (!/^-?\d+$/u.test(value ?? "")) return null;
  const integer = Number(value);
  return Number.isSafeInteger(integer) ? integer : null;
}

async function scanProbe(sourcePath, stream, section, fields, inspect) {
  const child = spawn("ffprobe", [
    "-v", "error", "-select_streams", stream, `-show_${section}s`,
    "-show_entries", `${section}=${fields}`, "-of", "compact", sourcePath,
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let error = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { error = (error + chunk).slice(-2000); });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const consume = async () => {
    for await (const line of lines) {
      const [name, ...values] = line.split("|");
      if (name !== section) continue;
      const entries = values.map((field) => field.split("=")).filter((field) => field.length === 2);
      inspect(Object.fromEntries(entries));
    }
  };
  try {
    const [[code]] = await Promise.all([once(child, "close"), consume()]);
    if (code !== 0) throw new Error(`FFprobe could not scan video ${section}s: ${error.trim()}`);
  } finally {
    lines.close();
    if (child.exitCode === null) child.kill();
  }
}

export async function probeVideoTiming(sourcePath, videoIndex) {
  const selector = videoIndex === undefined ? "V:0" : String(videoIndex);
  const { stdout } = await run("ffprobe", [
    "-v", "error", "-select_streams", selector, "-show_entries",
    "stream=index,time_base,r_frame_rate,avg_frame_rate,start_pts,duration_ts", "-of", "json", sourcePath,
  ]);
  const stream = JSON.parse(stdout).streams?.[0];
  const timeBase = positiveRational(stream?.time_base);
  const unresolved = (reason) => new Error(`Unresolvable video timebase for stream ${selector} in ${sourcePath}: ${reason}.`);
  if (!timeBase) throw unresolved("missing or invalid stream timebase");
  const tick = parseRational(timeBase);
  const nominal = positiveRational(stream.r_frame_rate);
  const average = positiveRational(stream.avg_frame_rate);
  let candidates = [...new Set([nominal, average, ...STANDARD_RATES].filter(Boolean))]
    .map((rate) => ({ rate, ticksPerFrame: 1 / (parseRational(rate) * tick) }));
  const matchGrid = (offset, index, interval) => {
    candidates = candidates.filter(({ ticksPerFrame }) => {
      // Allow timestamp rounding, but never let a coarse tick hide a whole frame.
      const tolerance = Math.min(1, ticksPerFrame / 2) + 1e-7;
      return Math.abs(offset - index * ticksPerFrame) <= tolerance
        && Math.abs(interval - ticksPerFrame) <= tolerance;
    });
  };
  let count = 0;
  let first = null;
  let penultimate = null;
  let last = null;
  let lastDuration = null;
  await scanProbe(sourcePath, selector, "frame", "best_effort_timestamp,duration,pkt_duration", (frame) => {
    const pts = integerField(frame.best_effort_timestamp);
    if (pts === null || (last !== null && pts < last)) throw unresolved("missing or nonmonotone presentation timestamp");
    first ??= pts;
    if (pts === last) candidates = [];
    if (last !== null && candidates.length) matchGrid(pts - first, count, pts - last);
    penultimate = last;
    last = pts;
    lastDuration = integerField(frame.duration) || integerField(frame.pkt_duration);
    count++;
  });
  if (!count) throw unresolved("no displayed frames");
  let end = lastDuration > 0 ? last + lastDuration : null;
  let endEvidence = end !== null ? "decoded-frame-duration" : null;
  if (end === null) {
    await scanProbe(sourcePath, selector, "packet", "pts,duration", (packet) => {
      const pts = integerField(packet.pts);
      const duration = integerField(packet.duration);
      if (pts === last && duration > 0) end = Math.max(end ?? -Infinity, pts + duration);
    });
    if (end !== null) endEvidence = "matching-video-packet-duration";
  }
  const start = integerField(stream.start_pts);
  const duration = integerField(stream.duration_ts);
  const streamEnd = start !== null && duration > 0 ? start + duration : null;
  if (end === null && streamEnd > last) {
    end = streamEnd;
    endEvidence = "video-stream-end";
  }
  // Some reordered streams report a decode-clock end just before the last picture.
  // Extend by one supported frame period only when both the neighboring PTS and
  // the reported video end support that estimate.
  if (end === null && streamEnd !== null && penultimate !== null && last > penultimate) {
    const rate = candidates[0]?.rate ?? (STANDARD_RATES.includes(nominal) ? nominal : null);
    const period = rate && Math.round(1 / (parseRational(rate) * tick));
    if (period > 0 && last - penultimate <= 4 * period && last - streamEnd <= period) {
      end = last + period;
      endEvidence = "frame-period-estimate";
    }
  }
  if (!Number.isSafeInteger(end) || end <= last) throw unresolved("missing presentation end for the final picture");
  if (candidates.length) matchGrid(end - first, count, end - last);
  const constant = candidates[0];
  return {
    cadence: constant ? "cfr" : "vfr",
    stream_index: stream.index,
    time_base: timeBase,
    first_pts: first,
    last_pts: last,
    end_pts: end,
    end_evidence: endEvidence,
    first_presentation_s: first * tick,
    last_presentation_s: last * tick,
    duration_s: (end - first) * tick,
    frame_count: count,
    target_rate: constant?.rate ?? (STANDARD_RATES.includes(nominal) ? nominal : "30/1"),
  };
}

export async function probeDecodedAudioBounds(path, audio) {
  const tick = parseRational(positiveRational(audio.time_base));
  if (!(tick > 0) || !(audio.sample_rate > 0)) throw new Error(`Invalid timebase or sample rate for audio stream ${audio.stream_index}.`);
  let first = Infinity;
  let end = -Infinity;
  let packetSeconds = 0;
  await scanProbe(path, String(audio.stream_index), "frame", "best_effort_timestamp,nb_samples", (frame) => {
    const pts = integerField(frame.best_effort_timestamp);
    const samples = integerField(frame.nb_samples);
    if (pts === null || !(samples > 0)) return;
    const start = pts * tick;
    const duration = samples / audio.sample_rate;
    first = Math.min(first, start);
    end = Math.max(end, start + duration);
    packetSeconds = Math.max(packetSeconds, duration);
  });
  if (!Number.isFinite(first) || !(end > first)) throw new Error(`Could not verify the decoded samples of audio stream ${audio.stream_index}.`);
  return { first, duration: end - first, packetSeconds };
}

export function selectDialogueTrack(audioStreams, requestedOrdinal) {
  if (!audioStreams.length) {
    throw new Error("The source does not contain an audio stream. Available audio tracks: none.");
  }
  const tracks = [...audioStreams].sort((a, b) => a.audio_ordinal - b.audio_ordinal);
  if (requestedOrdinal === undefined) {
    const defaultTrack = tracks.find((track) => track.is_default);
    return { ...(defaultTrack || tracks[0]), reason: defaultTrack ? "default" : "first" };
  }
  const ordinal = typeof requestedOrdinal === "number" || /^\d+$/u.test(requestedOrdinal)
    ? Number(requestedOrdinal)
    : NaN;
  const requested = Number.isSafeInteger(ordinal) && ordinal >= 0
    ? tracks.find((track) => track.audio_ordinal === ordinal)
    : null;
  if (!requested) {
    const descriptions = tracks.map((track) => {
      const details = [track.title, track.language, track.channel_layout || track.codec].filter(Boolean);
      return `${track.audio_ordinal} (stream ${track.stream_index}${details.length ? `, ${details.join(", ")}` : ""})`;
    });
    throw new Error(`--audio-track requires an available zero-based audio ordinal. Available audio tracks: ${descriptions.join("; ")}.`);
  }
  return { ...requested, reason: "explicit" };
}

export async function extractAnalysisAudio(sourcePath, outputPath, audioIndex, alignment) {
  if (!Number.isInteger(audioIndex) || audioIndex < 0 || (alignment && alignment.audio_stream_index !== audioIndex)) {
    throw new Error(`Invalid analysis audio stream ${audioIndex} for ${sourcePath}.`);
  }
  const transform = alignment && alignedAudioFilter(alignment, ANALYSIS_SAMPLE_RATE);
  await run("ffmpeg", [
    "-y",
    ...(alignment ? ["-copyts"] : []),
    "-i",
    sourcePath,
    "-map", `0:${audioIndex}`,
    "-vn",
    ...(transform ? ["-af", transform.filter] : []),
    "-ac",
    "1",
    "-ar",
    String(ANALYSIS_SAMPLE_RATE),
    "-c:a",
    "pcm_s16le",
    outputPath,
  ]);
  if (transform) {
    const { filter, ...samples } = transform;
    return { ...samples, sample_rate: ANALYSIS_SAMPLE_RATE, analysis_origin_s: 0 };
  }
}

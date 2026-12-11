import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { run, sha256 } from "./runtime.mjs";

export const AUDIO_ANALYSIS_MANIFEST = "audio-analysis-manifest.json";
export const ANALYSIS_SAMPLE_RATE = 16000;

function integer(value) {
  return typeof value === "string" && /^-?\d+$/u.test(value) ? BigInt(value) : null;
}

function fraction(value) {
  const match = /^(\d+)\/(\d+)$/u.exec(value);
  return match && Number(match[1]) > 0 && Number(match[2]) > 0
    ? { numerator: BigInt(match[1]), denominator: BigInt(match[2]) }
    : null;
}

function time(point) {
  const base = fraction(point.time_base);
  return { numerator: BigInt(point.pts) * base.numerator, denominator: base.denominator };
}

function difference(left, right) {
  return {
    numerator: left.numerator * right.denominator - right.numerator * left.denominator,
    denominator: left.denominator * right.denominator,
  };
}

function seconds(value) {
  return Number(value.numerator) / Number(value.denominator);
}

function toSamples({ numerator, denominator }, rate) {
  const sign = numerator < 0n ? -1n : 1n;
  const samples = (2n * numerator * sign * BigInt(rate) + denominator) / (2n * denominator);
  const converted = Number(samples * sign);
  if (!Number.isSafeInteger(converted)) throw new Error("Audio timing exceeds the supported sample range.");
  return converted;
}

async function presentation(path, index, earlyOnly, visitFrame) {
  const child = spawn("ffprobe", [
    "-v", "error", "-select_streams", String(index),
    ...(earlyOnly ? ["-read_intervals", "%+#64"] : []),
    "-show_frames", "-show_streams", "-show_entries",
    "frame=pts,best_effort_timestamp,duration,pkt_duration,nb_samples:stream=index,start_pts,time_base,duration_ts,sample_rate",
    "-of", "compact=p=1:nk=0", path,
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-4096); });
  const result = new Promise((resolve) => {
    child.once("error", (error) => resolve(error));
    child.once("close", (code) => resolve(code === 0 ? null : new Error(stderr.trim() || `ffprobe exited with status ${code}`)));
  });

  let stream;
  let first;
  let last;
  let previous;
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.startsWith("frame|") && !line.startsWith("stream|")) continue;
      const [section, ...fields] = line.split("|");
      const values = Object.fromEntries(fields.filter((field) => field.includes("=")).map((field) => field.split("=", 2)));
      if (section === "stream") {
        stream = values;
        continue;
      }
      const frame = {
        pts: integer(values.best_effort_timestamp) ?? integer(values.pts),
        duration: integer(values.duration) ?? integer(values.pkt_duration),
        samples: integer(values.nb_samples),
      };
      first ??= frame;
      previous = last;
      last = frame;
      visitFrame?.(frame);
    }
  } catch (error) {
    child.kill();
    throw error;
  } finally {
    lines.close();
  }
  const error = await result;
  if (error) throw new Error(`Could not read presentation timestamps for stream ${index} in ${path}: ${error.message}`, { cause: error });
  return { stream, first, last, previous };
}

async function firstPresentation(path, index) {
  const early = await presentation(path, index, true);
  return early.first ? early : presentation(path, index, false);
}

function firstPoint({ stream, first }) {
  if (!fraction(stream?.time_base) || first?.pts == null) return null;
  return { pts: String(first.pts), time_base: stream.time_base };
}

async function pictureDuration(path, index, video, start) {
  const { stream } = video;
  const duration = integer(stream.duration_ts);
  if (duration > 0n && integer(stream.start_pts) === BigInt(start.pts)) {
    return { pts: String(duration), time_base: start.time_base };
  }
  const { last, previous } = await presentation(path, index, false);
  const lastDuration = last?.duration > 0n ? last.duration
    : last?.pts != null && previous?.pts != null ? last.pts - previous.pts : null;
  if (last?.pts == null || !(lastDuration > 0n)) return null;
  return { pts: String(last.pts + lastDuration - BigInt(start.pts)), time_base: start.time_base };
}

export async function probeAudioAlignment(mediaPath, videoIndex, audioIndex) {
  const [video, audio] = await Promise.all([
    firstPresentation(mediaPath, videoIndex),
    firstPresentation(mediaPath, audioIndex),
  ]);
  const videoStart = firstPoint(video);
  const audioStart = firstPoint(audio);
  const duration = videoStart && await pictureDuration(mediaPath, videoIndex, video, videoStart);
  if (!videoStart || !audioStart || !duration || !(Number(duration.pts) > 0) || !(Number(audio.stream?.sample_rate) > 0)) {
    throw new Error(
      `Could not establish audio alignment in ${mediaPath} for video stream ${videoIndex} and audio stream ${audioIndex} ` +
      `(decoded video ${JSON.stringify(videoStart)}, audio ${JSON.stringify(audioStart)}, picture span ${JSON.stringify(duration)}, ` +
      `container starts ${video.stream?.start_pts ?? "missing"}/${audio.stream?.start_pts ?? "missing"}).`,
    );
  }
  return {
    video_stream_index: videoIndex,
    audio_stream_index: audioIndex,
    video_start: videoStart,
    audio_start: audioStart,
    picture_duration: duration,
    picture_duration_s: seconds(time(duration)),
    offset_s: seconds(difference(time(audioStart), time(videoStart))),
    audio_sample_rate: Number(audio.stream.sample_rate),
  };
}

function commonDenominator(a, b) {
  let left = a;
  let right = b;
  while (right) [left, right] = [right, left % right];
  const common = a / left * b;
  return common <= 2147483647 ? common : b;
}

export function alignedAudioFilter(alignment, rate, finalSamples = null) {
  const samples = toSamples(difference(time(alignment.audio_start), time(alignment.video_start)), rate);
  const sampleCount = finalSamples ?? toSamples(time(alignment.picture_duration), rate);
  const audioTick = seconds(fraction(alignment.audio_start.time_base));
  const tolerance = Math.max(audioTick, 1 / alignment.audio_sample_rate).toFixed(12);
  const timeBase = commonDenominator(alignment.audio_sample_rate, rate);
  const timestampShift = samples * (timeBase / rate);
  return {
    filter: `asettb=1/${timeBase},asetpts=PTS-STARTPTS+${timestampShift},` +
      `aresample=${rate}:async=1:first_pts=0:min_comp=${tolerance}:min_hard_comp=${tolerance},` +
      `apad=whole_len=${sampleCount},atrim=end_sample=${sampleCount},asetpts=N/SR/TB`,
    applied_pad_samples: Math.max(0, samples),
    applied_trim_samples: Math.max(0, -samples),
    sample_count: sampleCount,
  };
}

export async function pcmWavProperties(path) {
  const { stdout } = await run("ffprobe", [
    "-v", "error", "-select_streams", "a:0", "-show_entries",
    "stream=codec_name,channels,sample_rate,duration_ts,time_base:format=format_name", "-of", "json", path,
  ]);
  const data = JSON.parse(stdout);
  const stream = data.streams[0];
  const sampleCount = Number(stream?.duration_ts);
  if (data.format?.format_name !== "wav" || stream?.codec_name !== "pcm_s16le" || stream.channels !== 1 ||
      Number(stream.sample_rate) !== ANALYSIS_SAMPLE_RATE || stream.time_base !== `1/${ANALYSIS_SAMPLE_RATE}` ||
      !Number.isSafeInteger(sampleCount) || sampleCount <= 0) {
    throw new Error(`Invalid mono PCM analysis WAV: ${path}`);
  }
  return { pcm_format: stream.codec_name, channels: stream.channels, sample_rate: Number(stream.sample_rate), sample_count: sampleCount };
}

export async function createAudioAnalysisManifest(wavPath, { source, editMedia, alignment, transform, rawTranscriptOrigin = 0 }) {
  const wav = await pcmWavProperties(wavPath);
  if (wav.sample_count !== transform.sample_count) {
    throw new Error(`Aligned WAV contains ${wav.sample_count} samples, expected ${transform.sample_count}.`);
  }
  return {
    schema_version: "1.0",
    source_asset_id: "source-001",
    source_sha256: source.sha256,
    edit_media_sha256: editMedia.sha256,
    video_stream_index: alignment.video_stream_index,
    audio_stream_index: alignment.audio_stream_index,
    video_start: alignment.video_start,
    audio_start: alignment.audio_start,
    picture_duration: alignment.picture_duration,
    offset_s: alignment.offset_s,
    applied_pad_samples: transform.applied_pad_samples,
    applied_trim_samples: transform.applied_trim_samples,
    analysis_origin_s: 0,
    raw_transcript_origin_s: rawTranscriptOrigin,
    ...wav,
    wav_sha256: await sha256(wavPath),
    mapping: { source_time: "first_displayed_video_frame", precision_samples: 1 },
  };
}

async function pcmDigest(path) {
  const properties = await pcmWavProperties(path);
  const { stdout } = await run("ffmpeg", [
    "-v", "error", "-i", path, "-map", "0:a:0", "-c", "copy", "-f", "hash", "-hash", "sha256", "-",
  ]);
  return `${properties.sample_count}:${stdout.trim()}`;
}

async function legacyExtraction(path, wavPath, selectedIndex) {
  const { stderr } = await run("ffmpeg", [
    "-nostats", "-y", "-i", path, ...(selectedIndex == null ? [] : ["-map", `0:${selectedIndex}`]),
    "-vn", "-ac", "1", "-ar", String(ANALYSIS_SAMPLE_RATE), "-c:a", "pcm_s16le", wavPath,
  ]);
  return Number(/Stream #0:(\d+) -> #0:0/u.exec(stderr)?.[1]);
}

async function continuousAudio(path, index) {
  const timing = await firstPresentation(path, index);
  const point = firstPoint(timing);
  if (!point || !(Number(timing.stream.sample_rate) > 0)) return false;
  const rate = BigInt(timing.stream.sample_rate);
  const base = fraction(point.time_base);
  const tickAtRate = base.numerator * rate;
  const tolerance = tickAtRate > base.denominator ? tickAtRate : base.denominator;
  const first = BigInt(point.pts);
  let sampleCount = 0n;
  let continuous = true;
  await presentation(path, index, false, (frame) => {
    if (!continuous) return;
    if (frame.pts == null || !(frame.samples > 0n)) {
      continuous = false;
      return;
    }
    const error = (frame.pts - first) * tickAtRate - sampleCount * base.denominator;
    continuous = error >= -tolerance && error <= tolerance;
    sampleCount += frame.samples;
  });
  return continuous && sampleCount > 0n;
}

export async function proveLegacyAudioMapping({ sourcePath, editPath, legacyWavPath, sourceAudioIndex, legacyAudioIndex, alignment }) {
  const directory = await mkdtemp(join(tmpdir(), "legacy-dialogue-"));
  try {
    const reconstructed = join(directory, "legacy.wav");
    const usedIndex = await legacyExtraction(sourcePath, reconstructed, legacyAudioIndex);
    if (usedIndex !== sourceAudioIndex || await pcmDigest(legacyWavPath) !== await pcmDigest(reconstructed) ||
        !await continuousAudio(sourcePath, usedIndex)) return null;
    if (editPath !== sourcePath) {
      const prepared = join(directory, "prepared.wav");
      await legacyExtraction(editPath, prepared, alignment.audio_stream_index);
      if (await pcmDigest(prepared) !== await pcmDigest(reconstructed) ||
          !await continuousAudio(editPath, alignment.audio_stream_index)) return null;
    }
    const offsetSamples = toSamples(difference(time(alignment.audio_start), time(alignment.video_start)), ANALYSIS_SAMPLE_RATE);
    return offsetSamples / ANALYSIS_SAMPLE_RATE;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

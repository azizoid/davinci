import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";

import { alignedAudioFilter } from "./audio-alignment.mjs";

function escapeXml(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

const PAUSE_WINDOW_MS = 20;
const PAUSE_ACTIVITY_DBFS = -60;
const PCM_FULL_SCALE = 32768;
const PAUSE_ACTIVITY_PEAK = PCM_FULL_SCALE * 10 ** (PAUSE_ACTIVITY_DBFS / 20);

function readPcm16Wav(buffer) {
  if (buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("Audio review requires a PCM WAV file.");
  }
  const riffEnd = buffer.readUInt32LE(4) + 8;
  if (riffEnd > buffer.length) throw new Error("Audio review WAV is truncated.");
  let offset = 12;
  let encoding = 0;
  let blockAlign = 0;
  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataSize = 0;
  while (offset + 8 <= riffEnd) {
    const name = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const content = offset + 8;
    if (content + size > riffEnd) throw new Error("Audio review WAV chunk is truncated.");
    if (name === "fmt " && size >= 16) {
      encoding = buffer.readUInt16LE(content);
      blockAlign = buffer.readUInt16LE(content + 12);
      channels = buffer.readUInt16LE(content + 2);
      sampleRate = buffer.readUInt32LE(content + 4);
      bitsPerSample = buffer.readUInt16LE(content + 14);
      if (encoding === 0xfffe && size >= 40 && buffer.readUInt16LE(content + 16) >= 22
        && buffer.readUInt16LE(content + 18) === 16
        && buffer.subarray(content + 24, content + 40).equals(Buffer.from("0100000000001000800000aa00389b71", "hex"))) encoding = 1;
    } else if (name === "data") {
      dataStart = content;
      dataSize = size;
      break;
    }
    offset = content + size + (size % 2);
  }
  if (dataStart < 0 || encoding !== 1 || bitsPerSample !== 16 || channels < 1 || sampleRate < 1
    || blockAlign !== channels * 2 || dataSize % blockAlign !== 0) {
    throw new Error("Audio review supports PCM 16-bit WAV audio only.");
  }
  return { sampleRate, channels, dataStart, dataSize };
}

function matchesAnalysisClock({ alignment, probe }, manifest) {
  return alignment && Number.isInteger(alignment.audio_stream_index) && alignment.audio_stream_index >= 0
    && alignment.audio_stream_index === probe.audio.stream_index
    && alignment.video_stream_index === probe.video?.stream_index
    && alignment.audio_sample_rate === probe.audio.sample_rate
    && ["video_stream_index", "audio_stream_index", "video_start", "audio_start", "picture_duration"]
      .every((key) => manifest[key] != null && isDeepStrictEqual(manifest[key], alignment[key]))
    && alignedAudioFilter(alignment, manifest.sample_rate).sample_count === manifest.sample_count;
}

async function scanTrackSamples({ alignment, probe, editPath }, transform, visit) {
  const child = spawn("ffmpeg", [
    "-nostdin", "-v", "error", "-xerror", "-copyts", "-i", editPath, "-map", `0:${alignment.audio_stream_index}`,
    "-vn", "-af", transform.filter, "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1",
  ], { stdio: ["ignore", "pipe", "ignore"] });
  const completed = once(child, "close").then(([code]) => code === 0, () => false);
  const frameBytes = 2 * probe.audio.channels;
  let tail = Buffer.alloc(0);
  let frames = 0;
  try {
    for await (const chunk of child.stdout) {
      const pcm = tail.length ? Buffer.concat([tail, chunk]) : chunk;
      const end = pcm.length - pcm.length % frameBytes;
      const count = end / frameBytes;
      if (frames + count > transform.sample_count) return false;
      visit(pcm.subarray(0, end), frames);
      frames += count;
      tail = pcm.subarray(end);
    }
    return tail.length === 0 && frames === transform.sample_count && await completed;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await completed;
  }
}

function pauseMeasurements(gaps, rate, count, channels) {
  const windowSize = Math.max(1, Math.round(rate * PAUSE_WINDOW_MS / 1000));
  const measurements = gaps.map((gap) => {
    const first = Math.ceil((gap.start_s ?? gap.start_ms / 1000) * rate - 1e-7);
    const end = Math.ceil((gap.end_s ?? gap.end_ms / 1000) * rate - 1e-7);
    const valid = Number.isSafeInteger(first) && Number.isSafeInteger(end) && first >= 0 && end <= count && end > first;
    const windows = valid ? Math.ceil((end - first) / windowSize) : 0;
    return { first, end, peaks: valid ? new Uint16Array(windows) : null, energy: new Float64Array(windows) };
  });
  const ordered = measurements.filter((gap) => gap.peaks).sort((a, b) => a.first - b.first);
  let next = 0;
  const visit = (pcm, firstFrame) => {
    const frameBytes = channels * 2;
    const endFrame = firstFrame + pcm.length / frameBytes;
    while (next < ordered.length && ordered[next].end <= firstFrame) next++;
    for (let i = next; i < ordered.length && ordered[i].first < endFrame; i++) {
      const { first, end, peaks, energy } = ordered[i];
      let start = Math.max(firstFrame, first);
      const stop = Math.min(endFrame, end);
      while (start < stop) {
        const window = Math.floor((start - first) / windowSize);
        const limit = Math.min(first + (window + 1) * windowSize, stop);
        let peak = peaks[window];
        // Use the loudest channel at each sample. A stereo downmix can hide a reaction.
        for (let pos = (start - firstFrame) * frameBytes; pos < (limit - firstFrame) * frameBytes; pos += frameBytes) {
          let sample = 0;
          for (let channel = 0; channel < channels; channel++) {
            sample = Math.max(sample, Math.abs(pcm.readInt16LE(pos + 2 * channel)));
          }
          peak = Math.max(peak, sample);
          energy[window] += sample * sample;
        }
        peaks[window] = peak;
        start = limit;
      }
    }
  };
  const finish = (evidence) => measurements.map(({ first, end, peaks, energy }, index) => {
    const result = evidence[index];
    if (!peaks) return result;
    let peak = 0;
    result.activity_levels = [];
    for (const [window, value] of peaks.entries()) {
      peak = Math.max(value, peak);
      if (value <= PAUSE_ACTIVITY_PEAK) continue;
      const start = first + window * windowSize;
      result.activity_windows.push({
        start_ms: start * 1000 / rate, end_ms: Math.min(start + windowSize, end) * 1000 / rate,
      });
      result.activity_levels.push({
        peak_dbfs: 20 * Math.log10(value / PCM_FULL_SCALE),
        rms_dbfs: 10 * Math.log10(energy[window] / Math.min(windowSize, end - start) / PCM_FULL_SCALE ** 2),
      });
    }
    result.clock_verified = true;
    result.peak_level_dbfs = peak ? 20 * Math.log10(peak / PCM_FULL_SCALE) : null;
    return result;
  });
  return { visit, finish };
}

export async function measurePauseEvidence(audioPath, candidateGaps, manifest, media) {
  const evidence = candidateGaps.map(({ id, start_ms, end_ms }) => ({
    id, start_ms, end_ms, clock_verified: false, peak_level_dbfs: null, activity_windows: [],
  }));
  const { channels, sample_rate: rate } = media?.probe?.audio ?? {};
  if (!candidateGaps.length || manifest?.analysis_origin_s !== 0 || manifest.mapping?.source_time !== "first_displayed_video_frame"
    || manifest.pcm_format !== "pcm_s16le" || manifest.channels !== 1
    || !Number.isSafeInteger(rate) || rate <= 0 || !Number.isSafeInteger(channels) || channels <= 0) return evidence;
  try {
    const wav = await readFile(audioPath);
    const format = readPcm16Wav(wav);
    if (format.channels !== 1 || format.sampleRate !== manifest.sample_rate || format.dataSize / 2 !== manifest.sample_count
      || (manifest.wav_sha256 && createHash("sha256").update(wav).digest("hex") !== manifest.wav_sha256)) return evidence;

    // The transcription WAV retains the full bandwidth only for a matching mono track.
    if (channels === 1 && rate === format.sampleRate) {
      const measurements = pauseMeasurements(candidateGaps, rate, manifest.sample_count, channels);
      measurements.visit(wav.subarray(format.dataStart, format.dataStart + format.dataSize), 0);
      return measurements.finish(evidence);
    }
    if (!matchesAnalysisClock(media, manifest)) return evidence;
    const transform = alignedAudioFilter(media.alignment, rate);
    const measurements = pauseMeasurements(candidateGaps, rate, transform.sample_count, channels);
    if (await scanTrackSamples(media, transform, measurements.visit)) return measurements.finish(evidence);
  } catch {
    // Unverified audio protects the gap from automatic removal.
  }
  return evidence;
}

function makeWaveformSvg(buffer, format, range, tokens, index) {
  const paddingMs = 1400;
  const startMs = Math.max(0, range.start_ms - paddingMs);
  const endMs = range.end_ms + paddingMs;
  const startFrame = Math.floor((startMs / 1000) * format.sampleRate);
  const windowEndFrame = Math.ceil(endMs * format.sampleRate / 1000);
  const sampleCount = format.dataSize / (format.channels * 2);
  const width = 1600;
  const height = 420;
  const graphTop = 96;
  const graphHeight = 220;
  const centerY = graphTop + graphHeight / 2;
  const sampleAtX = (x) => startFrame + Math.floor((windowEndFrame - startFrame) * x / width);
  const amplitude = [];
  for (let x = 0; x < width; x += 1) {
    const from = sampleAtX(x);
    const to = Math.min(sampleCount, sampleAtX(x + 1));
    let peak = 0;
    for (let frame = from; frame < to; frame += 1) {
      let mixedSample = 0;
      for (let channel = 0; channel < format.channels; channel += 1) {
        mixedSample += buffer.readInt16LE(format.dataStart + (frame * format.channels + channel) * 2);
      }
      peak = Math.max(peak, Math.abs(mixedSample / format.channels) / 32768);
    }
    amplitude.push(peak);
  }
  const waveform = amplitude.map((peak, x) => {
    const halfHeight = Math.max(1, peak * (graphHeight / 2));
    return `M${x} ${centerY - halfHeight}V${centerY + halfHeight}`;
  }).join("");
  const xAt = (ms) => ((ms - startMs) / (endMs - startMs)) * width;
  const wordLabels = tokens
    .filter((word) => word.end_s * 1000 > startMs && word.start_s * 1000 < endMs)
    .map((word) => {
      const x = xAt(word.start_s * 1000);
      const label = escapeXml(word.text);
      return `<line x1="${x.toFixed(1)}" y1="${graphTop - 14}" x2="${x.toFixed(1)}" y2="${graphTop + graphHeight + 12}" stroke="#5f6570" stroke-width="1"/><text x="${x.toFixed(1)}" y="${graphTop - 22}" fill="#e6e6eb" font-family="sans-serif" font-size="15">${label}</text>`;
    }).join("");
  const cutX = xAt(range.start_ms);
  const cutWidth = Math.max(1, xAt(range.end_ms) - cutX);
  const ticks = Array.from({ length: 9 }, (_, tick) => {
    const ms = startMs + ((endMs - startMs) * tick) / 8;
    const x = (width * tick) / 8;
    return `<line x1="${x}" y1="${graphTop + graphHeight + 24}" x2="${x}" y2="${graphTop + graphHeight + 31}" stroke="#9ba0a8"/><text x="${x}" y="${graphTop + graphHeight + 52}" fill="#c3c6cc" text-anchor="middle" font-family="monospace" font-size="13">${(ms / 1000).toFixed(2)}s</text>`;
  }).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="#17191e"/><text x="24" y="34" fill="#fff" font-family="sans-serif" font-size="20">Cut review ${String(index + 1).padStart(2, "0")}: ${escapeXml(range.reason)}</text><text x="24" y="62" fill="#adb2ba" font-family="monospace" font-size="14">proposed source removal ${range.start_ms}–${range.end_ms} ms · waveform from source audio</text><rect x="${cutX.toFixed(1)}" y="${graphTop - 18}" width="${cutWidth.toFixed(1)}" height="${graphHeight + 28}" fill="#b63c3c" fill-opacity="0.24"/><path d="${waveform}" fill="none" stroke="#62b6df" stroke-width="1"/>${wordLabels}${ticks}</svg>`;
}

export async function writeAudioCutReviews(audioPath, ranges, words, outputDirectory, writeJson, timingMarkers = []) {
  const buffer = await readFile(audioPath);
  const format = readPcm16Wav(buffer);
  const tokens = [...words, ...timingMarkers.filter((marker) => marker.type === "audio_event")];
  const entries = [];
  for (const [index, range] of ranges.entries()) {
    const filename = `cut-${String(index + 1).padStart(3, "0")}.svg`;
    const windowStartMs = Math.max(0, range.start_ms - 1400);
    const windowEndMs = range.end_ms + 1400;
    const svg = makeWaveformSvg(buffer, format, range, tokens, index);
    await writeFile(`${outputDirectory}/${filename}`, svg, "utf8");
    entries.push({ filename, start_ms: windowStartMs, end_ms: windowEndMs, cut_start_ms: range.start_ms, cut_end_ms: range.end_ms, reason: range.reason });
  }
  await writeJson(`${outputDirectory}/index.json`, { schema_version: "1.0", windows: entries });
  return entries;
}

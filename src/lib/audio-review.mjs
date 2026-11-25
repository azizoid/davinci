import { readFile, writeFile } from "node:fs/promises";

function escapeXml(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function readPcm16Wav(buffer) {
  if (buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("Audio review requires a PCM WAV file.");
  }
  let offset = 12;
  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataSize = 0;
  while (offset + 8 <= buffer.length) {
    const name = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const content = offset + 8;
    if (name === "fmt ") {
      channels = buffer.readUInt16LE(content + 2);
      sampleRate = buffer.readUInt32LE(content + 4);
      bitsPerSample = buffer.readUInt16LE(content + 14);
    } else if (name === "data") {
      dataStart = content;
      dataSize = size;
      break;
    }
    offset = content + size + (size % 2);
  }
  if (dataStart < 0 || bitsPerSample !== 16 || channels < 1 || sampleRate < 1) {
    throw new Error("Audio review supports PCM 16-bit WAV audio only.");
  }
  return { sampleRate, channels, dataStart, dataSize };
}

function makeWaveformSvg(buffer, format, range, words, index) {
  const paddingMs = 1400;
  const startMs = Math.max(0, range.start_ms - paddingMs);
  const endMs = range.end_ms + paddingMs;
  const startFrame = Math.floor((startMs / 1000) * format.sampleRate);
  const endFrame = Math.min(Math.floor(format.dataSize / (format.channels * 2)), Math.ceil((endMs / 1000) * format.sampleRate));
  const width = 1600;
  const height = 420;
  const graphTop = 96;
  const graphHeight = 220;
  const centerY = graphTop + graphHeight / 2;
  const framesPerPixel = Math.max(1, Math.floor((endFrame - startFrame) / width));
  const amplitude = [];
  for (let x = 0; x < width; x += 1) {
    const from = startFrame + x * framesPerPixel;
    const to = Math.min(endFrame, from + framesPerPixel);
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
  const wordLabels = words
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

export async function writeAudioCutReviews(audioPath, ranges, words, outputDirectory, writeJson) {
  const buffer = await readFile(audioPath);
  const format = readPcm16Wav(buffer);
  const entries = [];
  for (const [index, range] of ranges.entries()) {
    const filename = `cut-${String(index + 1).padStart(3, "0")}.svg`;
    const windowStartMs = Math.max(0, range.start_ms - 1400);
    const windowEndMs = range.end_ms + 1400;
    const svg = makeWaveformSvg(buffer, format, range, words, index);
    await writeFile(`${outputDirectory}/${filename}`, svg, "utf8");
    entries.push({ filename, start_ms: windowStartMs, end_ms: windowEndMs, cut_start_ms: range.start_ms, cut_end_ms: range.end_ms, reason: range.reason });
  }
  await writeJson(`${outputDirectory}/index.json`, { schema_version: "1.0", windows: entries });
  return entries;
}

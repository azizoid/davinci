import { readdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { alignedAudioFilter } from "./audio-alignment.mjs";
import { displayDimensions, probeAudioAlignment } from "./probe.mjs";
import { ensureDir, fileExists, parseRational, run } from "./runtime.mjs";

const MUSIC_EXTENSIONS = new Set([".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac"]);
const FONT_PATH = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";
const RENDER_SAMPLE_RATE = 48000;
// afftdn delays audio by two 12.5 ms hops; feed silence through it to recover the picture tail.
const DENOISE_DELAY_SAMPLES = 1200;

export function clipFades(samples) {
  const length = Math.min(Math.round(0.012 * RENDER_SAMPLE_RATE), Math.floor(samples / 2));
  if (!length) return "anull";
  return `afade=t=in:ss=0:ns=${length},afade=t=out:ss=${samples - length}:ns=${length}`;
}

export function voiceFilter(dialogue) {
  return `${dialogue.filter},apad=pad_len=${DENOISE_DELAY_SAMPLES},` +
    `highpass=f=75,lowpass=f=15000,afftdn=nr=8:nf=-48:tn=1,` +
    `atrim=start_sample=${DENOISE_DELAY_SAMPLES}:end_sample=${dialogue.sample_count + DENOISE_DELAY_SAMPLES},asetpts=N/SR/TB,` +
    "acompressor=threshold=0.09:ratio=2.2:attack=20:release=220:makeup=1.2";
}

export async function discoverMusicTrack(workspacePath, explicitPath) {
  if (explicitPath) {
    if (!(await fileExists(explicitPath))) throw new Error(`Music track does not exist: ${explicitPath}`);
    return explicitPath;
  }

  const musicDirectory = join(workspacePath, "work", "music");
  await ensureDir(musicDirectory);
  const entries = await readdir(musicDirectory, { withFileTypes: true });
  const tracks = entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(musicDirectory, entry.name))
    .filter((path) => MUSIC_EXTENSIONS.has(path.slice(path.lastIndexOf(".")).toLowerCase()));
  if (tracks.length > 1) {
    throw new Error(`More than one music track is in ${musicDirectory}; pass --music with the track to use.`);
  }
  return tracks[0] || null;
}

export async function renderFinalMedia({ sourcePath, outputPath, plan, probe, projectAssetsPath, musicPath, alignment, trimOverlaps = false }) {
  const segments = plan.segments;
  if (!segments.length) throw new Error("Cannot render a timeline without kept segments.");

  alignment ??= await probeAudioAlignment(sourcePath, probe.video.stream_index, probe.audio.stream_index);
  await ensureDir(projectAssetsPath);
  const argumentsList = ["-y", "-copyts", "-i", sourcePath];
  if (musicPath) argumentsList.push("-stream_loop", "-1", "-i", musicPath);

  const filterParts = [];
  const framesPerSecond = parseRational(plan.source_timebase);
  const { width, height } = displayDimensions(probe.video);
  const aspect = probe.video.sample_aspect_ratio;
  const ratio = /^[1-9]\d*:[1-9]\d*$/u.test(aspect) ? aspect.split(":") : ["1", "1"];
  if (Math.abs(probe.video.rotation % 180) === 90) ratio.reverse();
  const chapterFiles = await writeChapterTitleFiles(previewCards(plan, trimOverlaps), projectAssetsPath);
  const dialogue = alignedAudioFilter(alignment, RENDER_SAMPLE_RATE);
  filterParts.push(
    `[0:${alignment.audio_stream_index}]${voiceFilter(dialogue)},` +
    `asplit=${segments.length}${segments.map((_, index) => `[clean${index}]`).join("")}`,
  );

  segments.forEach((segment, index) => {
    const startSample = Math.round(segment.source_start_frame * RENDER_SAMPLE_RATE / framesPerSecond);
    const endSample = Math.round(segment.source_end_frame * RENDER_SAMPLE_RATE / framesPerSecond);
    const videoFilters = [
      `trim=start_frame=${segment.source_start_frame}:end_frame=${segment.source_end_frame}`,
      "setpts=PTS-STARTPTS",
    ];
    const scale = segment.framing.scale;
    if (scale !== 1) {
      videoFilters.push(
        `crop=w=trunc(iw/${scale}/2)*2:h=trunc(ih/${scale}/2)*2`,
        `scale=${width}:${height}`,
      );
    }
    for (const chapterFile of chapterFiles.filter((chapter) => chapter.segment_index === index)) {
      const escapedTextPath = escapeFilterPath(chapterFile.path);
      const offset = segment.timeline_start_frame;
      const titleEnable = `between(n,${chapterFile.first - offset},${chapterFile.last - offset})`;
      videoFilters.push(
        `drawbox=x=0:y=h-190:w=iw:h=150:color=black@0.58:t=fill:enable='${titleEnable}'`,
        `drawtext=fontfile=${FONT_PATH}:textfile=${escapedTextPath}:fontcolor=white:fontsize=44:box=0:x=(w-text_w)/2:y=h-135:enable='${titleEnable}'`,
      );
    }
    // Rounding the crop to even pixels can change SAR. Concat requires every shot to agree.
    videoFilters.push(`setsar=sar=${ratio.join("/")}:max=65535`, "format=yuv420p");
    filterParts.push(`[0:${alignment.video_stream_index}]${videoFilters.join(",")}[v${index}]`);

    filterParts.push(
      `[clean${index}]atrim=start_sample=${startSample}:end_sample=${endSample},asetpts=PTS-STARTPTS,` +
      `${clipFades(endSample - startSample)}[a${index}]`,
    );
  });

  const videoInputs = segments.map((_, index) => `[v${index}]`).join("");
  const audioInputs = segments.map((_, index) => `[a${index}]`).join("");
  filterParts.push(`${videoInputs}concat=n=${segments.length}:v=1:a=0[vout]`);
  filterParts.push(`${audioInputs}concat=n=${segments.length}:v=0:a=1[speech]`);

  if (musicPath) {
    filterParts.push(
      `[1:a:0]aresample=${RENDER_SAMPLE_RATE},volume=0.12,afade=t=in:st=0:d=1[music]`,
      `[speech]asplit=2[sidechain][dialogue]`,
      `[music][sidechain]sidechaincompress=threshold=0.025:ratio=8:attack=25:release=500[ducked]`,
      `[dialogue][ducked]amix=inputs=2:duration=first:dropout_transition=2,alimiter=limit=0.95:latency=1[aout]`,
    );
  } else {
    filterParts.push("[speech]alimiter=limit=0.95:latency=1[aout]");
  }

  argumentsList.push(
    "-filter_complex", filterParts.join(";"),
    "-map", "[vout]", "-map", "[aout]",
    "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-r", plan.timeline_timebase,
    "-c:a", "aac", "-ar", String(RENDER_SAMPLE_RATE), "-b:a", "192k", "-movflags", "+faststart",
    "-metadata", "title=Autonomous AI Edit",
    outputPath,
  );
  await run("ffmpeg", argumentsList);
  return { source_path: sourcePath, output_path: outputPath, music_track: musicPath ? basename(musicPath) : null, treatments: {
    dialogue_cleanup: true,
    chapter_cards: chapterFiles.length,
    reframed_segments: segments.filter((segment) => segment.framing.scale !== 1).map((segment) => segment.segment_id),
  } };
}

async function writeChapterTitleFiles(cards, projectAssetsPath) {
  const titleFiles = [];
  for (const card of cards) {
    const path = join(projectAssetsPath, `chapter-${String(card.chapter_index + 1).padStart(2, "0")}.txt`);
    await writeFile(path, card.title.replaceAll(/\s+/gu, " ").trim(), "utf8");
    titleFiles.push({ ...card, path });
  }
  return titleFiles;
}

// Review and FFmpeg use the same inclusive frame bounds. A repair can only
// shorten the outgoing title. Tied starts cannot be fixed without dropping one.
export function previewCards(plan, trimOverlaps = false) {
  const fps = parseRational(plan.timeline_timebase);
  const cards = [];
  for (const [index, chapter] of (plan.chapters || []).entries()) {
    const segment = plan.segments[chapter.segment_index];
    if (!segment) continue;
    const start = chapter.segment_offset_seconds ?? 0;
    const length = segment.source_end_frame - segment.source_start_frame;
    const end = start + Math.min(4, Math.max(0.5, length / fps - start));
    const offset = segment.timeline_start_frame;
    const first = offset + Math.ceil(Number(start.toFixed(2)) * fps - 1e-7);
    const last = offset + Math.min(length - 1, Math.floor(Number(end.toFixed(2)) * fps + 1e-7));
    if (first <= last) cards.push({
      chapter_index: index, segment_index: chapter.segment_index, title: chapter.title, first, last,
    });
  }
  cards.sort((a, b) => a.first - b.first);
  if (trimOverlaps) {
    for (const [index, card] of cards.entries()) {
      const next = cards[index + 1];
      if (next && next.first > card.first && next.segment_index === card.segment_index) {
        card.last = Math.min(card.last, next.first - 1);
      }
    }
  }
  return cards;
}

function escapeFilterPath(path) {
  return `'${path.replaceAll("\\", "/").replaceAll(":", "\\:").replaceAll("'", "\\'")}'`;
}

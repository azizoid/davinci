import { randomUUID } from "node:crypto";
import { readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import { movAudioCodec, remuxSelectedDialogue } from "./dialogue-track.mjs";
import { probeDecodedAudioBounds, probeMedia, probeVideoTiming } from "./probe.mjs";
import { ensureDir, fileExists, parseRational, run, sha256, writeJson } from "./runtime.mjs";
import { verifyJobEditMedia } from "./workspace.mjs";

const MOV_TIMESCALE = 120000;
function frameRateProbe(probe, timing) {
  const fps = parseRational(timing.target_rate);
  return {
    ...probe,
    video: {
      ...probe.video,
      fps,
      fps_expression: timing.target_rate,
      frames: timing.frame_count,
      start_time_s: timing.first_presentation_s,
      duration_s: timing.frame_count / fps,
      presentation_duration_s: timing.frame_count / fps,
    },
  };
}

function targetFrameCount(timing) {
  if (timing.cadence === "cfr") return timing.frame_count;
  return Math.max(1, Math.ceil(timing.duration_s * parseRational(timing.target_rate) - 1e-7));
}

async function encodeEditMedia(input, output, sourceProbe, timing, dialogueTrack) {
  const video = sourceProbe.video;
  const relativeStart = timing.first_presentation_s - sourceProbe.format.start_time_s;
  const filter = [
    "setpts=PTS-STARTPTS",
    `fps=fps=${timing.target_rate}:round=down:eof_action=pass`,
    `tpad=stop_mode=clone:stop=${targetFrameCount(timing)}`,
    `trim=end_frame=${targetFrameCount(timing)}`,
    `settb=1/${MOV_TIMESCALE}`,
    `setpts=PTS+${Math.round(relativeStart * MOV_TIMESCALE)}`,
  ].join(",");
  const colorOptions = [
    ["-color_range", video.color_range],
    ["-colorspace", video.color_space],
    ["-color_trc", video.color_transfer],
    ["-color_primaries", video.color_primaries],
  ].filter(([, value]) => value && value !== "unknown" && value !== "unspecified").flat();
  const alpha = /^(yuva|gbrap|rgba|argb|bgra|abgr|ya|ayuv|vuya|pal8)/u.test(video.pixel_format) || video.alpha_mode;
  const fullChroma = alpha || /^(yuvj?444|gbr|rgb|bgr)/u.test(video.pixel_format);
  const profile = fullChroma ? "4" : video.bits_per_raw_sample > 8 ? "3" : "2";
  const pixelFormat = alpha ? "yuva444p10le" : fullChroma ? "yuv444p10le" : "yuv422p10le";
  const decoder = video.alpha_mode && ["vp8", "vp9"].includes(video.codec)
    ? ["-c:v", video.codec === "vp8" ? "libvpx" : "libvpx-vp9"] : [];
  const audioStreams = dialogueTrack ? [dialogueTrack] : sourceProbe.audio_streams;
  const audioOptions = audioStreams.flatMap((track, ordinal) => [
    `-c:a:${ordinal}`,
    movAudioCodec(track),
  ]);
  await run("ffmpeg", [
    "-v", "error", "-y", "-copyts", "-start_at_zero", ...decoder, "-i", input,
    "-map", `0:${video.stream_index}`, "-map", dialogueTrack ? `0:${dialogueTrack.stream_index}` : "0:a",
    "-vf", filter, "-fps_mode:v", "passthrough", "-enc_time_base:v", `1/${MOV_TIMESCALE}`,
    "-c:v", "prores_ks", "-profile:v", profile, "-pix_fmt", pixelFormat, ...colorOptions,
    ...audioOptions, "-video_track_timescale", String(MOV_TIMESCALE), "-movie_timescale", String(MOV_TIMESCALE),
    "-use_editlist", "1", "-avoid_negative_ts", "disabled", output,
  ]);
}

export async function verifyPreparedAudio(sourceProbe, preparedProbe, sourceTracks = sourceProbe.audio_streams, sourceVideoStart = sourceProbe.video.start_time_s) {
  const preparedTracks = preparedProbe.audio_streams;
  if (sourceTracks.length !== preparedTracks.length) throw new Error("Editing media did not preserve the mapped audio tracks.");
  const layout = (track) => track.channel_layout ?? ({ 1: "mono", 2: "stereo" })[track.channels];
  for (const [ordinal, source] of sourceTracks.entries()) {
    const prepared = preparedTracks[ordinal];
    if (source.channels !== prepared.channels || source.sample_rate !== prepared.sample_rate
      || (layout(source) && layout(source) !== layout(prepared))) {
      throw new Error(`Editing media changed the channel layout or sample rate of audio track ${source.audio_ordinal}.`);
    }
    const tick = Math.max(...[source, prepared, sourceProbe.video].map((stream) => parseRational(stream.time_base)));
    const tolerance = tick + 1 / source.sample_rate + 1e-7;
    const expectedOffset = source.start_time_s - sourceVideoStart;
    const actualOffset = prepared.start_time_s - preparedProbe.video.start_time_s;
    const metadataAgrees = Math.abs(expectedOffset - actualOffset) <= tolerance
      && (source.duration_s == null || (prepared.duration_s != null && Math.abs(source.duration_s - prepared.duration_s) <= tolerance));
    if (metadataAgrees) continue;

    // Stream headers can include encoder priming or omit sub-packet end padding.
    // Check decoded sample bounds before treating those differences as a timing error.
    const [original, converted] = await Promise.all([
      probeDecodedAudioBounds(sourceProbe.format.filename, source),
      probeDecodedAudioBounds(preparedProbe.format.filename, prepared),
    ]);
    const originalOffset = original.first - sourceVideoStart;
    const convertedOffset = converted.first - preparedProbe.video.start_time_s;
    const trailingPadding = source.codec === "aac" && prepared.codec === "aac"
      ? Math.max(original.packetSeconds, converted.packetSeconds)
      : 0;
    if (Math.abs(originalOffset - convertedOffset) > tolerance
      || Math.abs(original.duration - converted.duration) > 2 * tolerance + trailingPadding) {
      throw new Error(`Editing media changed the timing of audio track ${source.audio_ordinal}.`);
    }
  }
}

async function verifyPreparedVideo(path, sourceTiming, sourceProbe, dialogueTrack) {
  const probe = await probeMedia(path);
  const timing = await probeVideoTiming(path, probe.video.stream_index);
  const frameSeconds = 1 / parseRational(sourceTiming.target_rate);
  if (timing.cadence !== "cfr" || timing.target_rate !== sourceTiming.target_rate
    || timing.frame_count !== targetFrameCount(sourceTiming) || probe.video.frames !== timing.frame_count
    || Math.abs(timing.duration_s - sourceTiming.duration_s) > frameSeconds + 1e-7) {
    throw new Error("Prepared media does not preserve the presented picture at its expected constant frame rate.");
  }
  const verified = frameRateProbe(probe, timing);
  await verifyPreparedAudio(sourceProbe, verified, dialogueTrack ? [dialogueTrack] : undefined, sourceTiming.first_presentation_s);
  return verified;
}

export async function prepareEditMedia(workspace, sourceRef, sourceProbe, options = {}) {
  const input = join(workspace.projectPath, sourceRef.path);
  const timing = options.timing ?? await probeVideoTiming(input, sourceProbe.video.stream_index);
  const selected = options.dialogueTrack;
  const dialogueTrack = selected && sourceProbe.audio_streams.find((stream) =>
    stream.stream_index === selected.stream_index && stream.audio_ordinal === selected.audio_ordinal);
  if (selected && !dialogueTrack) throw new Error("The original media does not match the saved dialogue track.");
  const isolateDialogue = dialogueTrack && sourceProbe.audio_streams.length > 1;
  const dialogueReference = (probe) => dialogueTrack ? {
    source_audio_stream_index: dialogueTrack.stream_index,
    audio_stream_index: probe.audio_streams[0].stream_index,
  } : {};
  const pinned = options.verifiedEditMedia ?? (options.pinned && await verifyJobEditMedia(workspace, sourceRef, options.pinned));
  if (pinned) {
    if (timing.cadence === "vfr" && pinned.kind !== "cfr") {
      throw new Error("The media needs a constant frame rate editing copy. Use replan to rebuild the edit.");
    }
    const probe = pinned.kind === "original"
      ? frameRateProbe(sourceProbe, timing)
      : await verifyPreparedVideo(join(workspace.projectPath, pinned.path), timing, sourceProbe, dialogueTrack);
    const { source_audio_stream_index, audio_stream_index } = dialogueReference(probe);
    if (dialogueTrack && (isolateDialogue && pinned.kind === "original"
      || pinned.source_audio_stream_index !== source_audio_stream_index || pinned.audio_stream_index !== audio_stream_index)) {
      throw new Error("The saved editing media does not match the selected dialogue track.");
    }
    return { ...pinned, probe };
  }
  if (timing.cadence === "cfr" && !isolateDialogue) {
    const probe = frameRateProbe(sourceProbe, timing);
    return {
      path: sourceRef.path, sha256: sourceRef.sha256, source_sha256: sourceRef.sha256,
      kind: "original", probe, ...dialogueReference(probe),
    };
  }

  const path = `media/${workspace.jobId}/edit.mov`;
  const destination = join(workspace.projectPath, path);
  const directory = dirname(destination);
  const receiptPath = join(directory, "edit-media.json");
  if (await fileExists(destination)) {
    const receipt = await readFile(receiptPath, "utf8").then(JSON.parse).catch(() => null);
    return prepareEditMedia(workspace, sourceRef, sourceProbe, { ...options, timing, pinned: receipt || {} });
  }

  await ensureDir(directory);
  const temporary = join(directory, `.edit.${randomUUID()}.mov`);
  try {
    const remuxed = timing.cadence === "cfr" && isolateDialogue && !sourceProbe.video.alpha_mode
      && await remuxSelectedDialogue(input, temporary, sourceProbe, dialogueTrack);
    if (!remuxed) await encodeEditMedia(input, temporary, sourceProbe, timing, dialogueTrack);
    const probe = await verifyPreparedVideo(temporary, timing, sourceProbe, dialogueTrack);
    const reference = {
      path, sha256: await sha256(temporary), source_sha256: sourceRef.sha256,
      kind: timing.cadence === "vfr" ? "cfr" : "selected_audio",
      ...dialogueReference(probe),
    };
    await writeJson(receiptPath, reference);
    await rename(temporary, destination);
    return { ...reference, probe: { ...probe, format: { ...probe.format, filename: destination } } };
  } finally {
    await rm(temporary, { force: true });
  }
}

import { run } from "./runtime.mjs";

const MOV_AUDIO_CODECS = new Set([
  "aac", "alac", "pcm_s16le", "pcm_s16be", "pcm_s24le", "pcm_s24be",
  "pcm_s32le", "pcm_s32be", "pcm_f32le", "pcm_f32be", "pcm_f64le", "pcm_f64be",
]);

export function movAudioCodec(track) {
  if (MOV_AUDIO_CODECS.has(track.codec)) return "copy";
  return track.sample_format?.startsWith("dbl") ? "pcm_f64le"
    : track.sample_format?.startsWith("flt") ? "pcm_f32le"
    : "pcm_s32le";
}

export async function remuxSelectedDialogue(input, output, sourceProbe, dialogueTrack) {
  const [, timescale] = sourceProbe.video.time_base.split("/");
  try {
    await run("ffmpeg", [
      "-v", "error", "-y", "-copyts", "-start_at_zero", "-i", input,
      "-map", `0:${sourceProbe.video.stream_index}`, "-map", `0:${dialogueTrack.stream_index}`,
      "-c:v", "copy", "-c:a", movAudioCodec(dialogueTrack),
      "-video_track_timescale", timescale, "-movie_timescale", "120000",
      "-avoid_negative_ts", "disabled", "-use_editlist", "1", output,
    ]);
    return true;
  } catch (error) {
    if (!/Could not find tag for codec .* in stream #0|codec not currently supported in container|muxing is currently not supported/iu.test(error.cause?.stderr || "")) {
      throw error;
    }
    return false;
  }
}

export async function analysisAudioMatches(savedPath, freshPath) {
  async function decodedHash(path) {
    const { stdout: metadata } = await run("ffprobe", [
      "-v", "error", "-show_entries", "stream=codec_name,channels,sample_rate", "-of", "json", path,
    ]);
    const streams = JSON.parse(metadata).streams;
    if (streams.length !== 1 || streams[0].codec_name !== "pcm_s16le"
      || streams[0].channels !== 1 || Number(streams[0].sample_rate) !== 16000) return null;
    const { stdout } = await run("ffmpeg", [
      "-v", "error", "-xerror", "-i", path, "-map", "0:a:0", "-c:a", "pcm_s16le", "-f", "streamhash", "-",
    ]);
    return stdout.trim();
  }

  try {
    const [saved, fresh] = await Promise.all([decodedHash(savedPath), decodedHash(freshPath)]);
    return Boolean(saved) && saved === fresh;
  } catch {
    return false;
  }
}

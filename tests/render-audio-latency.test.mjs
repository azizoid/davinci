import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { probeAudioAlignment, probeMedia } from "../src/lib/probe.mjs";
import { clipFades, renderFinalMedia } from "../src/lib/render.mjs";
import { run } from "../src/lib/runtime.mjs";

const toolsAvailable = ["ffmpeg", "ffprobe"].every((tool) => spawnSync(tool, ["-version"]).status === 0);
const needsMediaTools = { skip: toolsAvailable ? false : "FFmpeg and FFprobe are required" };

async function samples(path) {
  const { stdout } = await run("ffmpeg", [
    "-v", "error", "-i", path, "-map", "0:a:0", "-ac", "1", "-ar", "48000",
    "-c:a", "pcm_s16le", "-f", "s16le", "-",
  ], { encoding: "buffer" });
  return new Int16Array(stdout.buffer, stdout.byteOffset, stdout.byteLength / 2);
}

function peak(values, start, end) {
  return values.subarray(Math.round(start * 48000), Math.round(end * 48000))
    .reduce((maximum, value) => Math.max(maximum, Math.abs(value)), 0);
}

for (const rate of [16000, 44100, 48000, 96000]) {
  test(`preview cleanup preserves timing and the picture tail at ${rate} Hz`, needsMediaTools, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "render-audio-latency-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const sourcePath = join(directory, "source.mov");
    await run("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "color=size=128x96:rate=120:duration=2",
      "-f", "lavfi", "-i", `aevalsrc='if(between(t,1,1.3)+gte(t,1.98),0.4*sin(2*PI*440*t),0)':s=${rate}:d=2`,
      "-c:v", "libx264", "-threads", "1", "-c:a", "pcm_s16le", sourcePath,
    ]);
    const probe = await probeMedia(sourcePath);
    const alignment = await probeAudioAlignment(sourcePath, probe.video.stream_index, probe.audio.stream_index);
    let musicPath;
    if (rate === 44100 || rate === 96000) {
      musicPath = join(directory, "music.wav");
      await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo", "-t", "2", musicPath]);
    }
    async function render(name, ranges) {
      const outputPath = join(directory, `${name}.mp4`);
      await renderFinalMedia({
        sourcePath, outputPath, probe, alignment, musicPath, projectAssetsPath: join(directory, "assets"),
        plan: { source_timebase: "120/1", timeline_timebase: "120/1", segments: ranges.map(([start, end]) => ({
          source_start_frame: start, source_end_frame: end, framing: { scale: 1 },
        })) },
      });
      return samples(outputPath);
    }

    const full = await render("full", [[0, 240]]);
    const onset = full.findIndex((value) => Math.abs(value) > 1000) / 48000;
    assert.ok(Math.abs(onset - 1) < 0.006, `marker starts at ${onset}s instead of 1s`);
    assert.ok(peak(full, 1.982, 1.99) > 1000, "cleanup must flush the audible source tail before trimming");

    const cut = await render("cut", [[0, 122], [238, 240]]);
    assert.ok(peak(cut, 1, 122 / 120) > 1000, "a cut 16.7 ms after the marker must retain it");
    assert.ok(peak(cut, 122 / 120 + 0.004, 124 / 120 - 0.004) > 500, "the final source frames must survive the join");
    assert.ok(Math.abs(cut.length / 48000 - 124 / 120) < 0.025, "cleanup must not extend or shorten the kept timeline");
  });
}

test("preview fades fit a single high-rate frame without overlap", () => {
  assert.equal(clipFades(48000), "afade=t=in:ss=0:ns=576,afade=t=out:ss=47424:ns=576");
  assert.equal(clipFades(801), "afade=t=in:ss=0:ns=400,afade=t=out:ss=401:ns=400");
  assert.equal(clipFades(1), "anull");
});

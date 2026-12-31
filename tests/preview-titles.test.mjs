import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { probeMedia } from "../src/lib/probe.mjs";
import { renderFinalMedia } from "../src/lib/render.mjs";
import { run } from "../src/lib/runtime.mjs";
import { verifiedJobOptions } from "./verified-job-fixture.mjs";

for (const [width, height, rotated, title] of [
  [160, 90, false, "Начало"],
  [160, 288, false, "Summer workshop for digital artists"],
  [960, 540, false, "W".repeat(46)],
  [180, 320, false, "Глава 100% готова"],
  [180, 320, true, "Большие открытия в городе"],
]) {
  test(`preview keeps both title and background inside ${width}×${height}${rotated ? " after rotation" : ""}`, verifiedJobOptions, async t => {
    const root = await mkdtemp(join(tmpdir(), "preview-title-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const fixture = join(root, "fixture.mov");
    const size = rotated ? `${height}x${width}` : `${width}x${height}`;
    await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `color=c=gray:size=${size}:rate=30`,
      "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "1",
      "-c:v", "libx264", "-threads", "1", "-c:a", "pcm_s16le", fixture]);
    const sourcePath = rotated ? join(root, "phone.mov") : fixture;
    if (rotated) await run("ffmpeg", ["-v", "error", "-i", fixture, "-c", "copy", "-metadata:s:v:0", "rotate=90", sourcePath]);
    const outputPath = join(root, "preview.mp4");
    const plan = {
      source_timebase: "30/1", timeline_timebase: "30/1",
      chapters: [{ segment_index: 0, timeline_start_frame: 2, title }],
      segments: [{ timeline_start_frame: 0, source_start_frame: 0, source_end_frame: 10, framing: { scale: rotated ? 1.15 : 1 } }],
    };
    const { treatments } = await renderFinalMedia({
      sourcePath, outputPath, plan, probe: await probeMedia(sourcePath), projectAssetsPath: join(root, "assets"),
    });
    assert.deepEqual(treatments.skipped_chapter_indices, [], "a safe layout exists for this title");
    const text = await readFile(join(root, "assets", "chapter-01.txt"), "utf8");
    assert.equal(text.replaceAll("\n", " "), title, "scaling and wrapping must preserve the whole title");
    if (rotated) assert.equal(text.split("\n").length, 2, "the long portrait title needs a second line");
    const { stdout } = await run("ffmpeg", ["-v", "error", "-i", outputPath, "-frames:v", "3",
      "-pix_fmt", "gray", "-f", "rawvideo", "-"], { encoding: "buffer" });
    const pixels = width * height;
    assert.equal(stdout.length, pixels * 3);
    const changed = value => value < 95 || value > 170;
    assert.ok(!stdout.subarray(0, pixels * 2).some(changed), "card appeared before its scheduled frame");
    const card = stdout.subarray(pixels * 2);
    assert.ok(card.some(value => value > 185), "title is missing");
    assert.ok(card.some(value => value < 90), "background is missing");
    const marginX = Math.ceil(width * 0.05);
    const marginY = Math.ceil(height * 0.05);
    const outside = card.findIndex((value, i) => {
      if (!changed(value)) return false;
      const x = i % width;
      const y = Math.floor(i / width);
      return x < marginX || x >= width - marginX || y < marginY || y >= height - marginY;
    });
    assert.equal(outside, -1, "card intrudes into the outer 5% of the picture");
  });
}

test("a previously visible card that no longer fits stops repair before probing the source", verifiedJobOptions, async t => {
  const root = await mkdtemp(join(tmpdir(), "preview-repair-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // The missing source makes an accidental media probe fail with a different error.
  await assert.rejects(renderFinalMedia({
    sourcePath: join(root, "unavailable.mov"), outputPath: join(root, "candidate.mp4"),
    projectAssetsPath: join(root, "assets"), trimOverlaps: true, expectedSkippedChapters: [],
    probe: { video: { stream_index: 0, width: 160, height: 90 }, audio: { stream_index: 1 } },
    plan: {
      source_timebase: "30/1", timeline_timebase: "30/1",
      chapters: [{ segment_index: 0, timeline_start_frame: 0, title: "W".repeat(100) }],
      segments: [{ timeline_start_frame: 0, source_start_frame: 0, source_end_frame: 30, framing: { scale: 1 } }],
    },
  }), /change which chapter cards are visible/u);
});

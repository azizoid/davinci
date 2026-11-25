import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { verifyEditPlan, verifyFcpXml, verifyResolveSnapshot } from "../src/lib/delivery-checks.mjs";
import { createFcpXml } from "../src/lib/fcpxml.mjs";

const rate = "30000/1001";
const fps = 30000 / 1001;
const probe = { format: { duration_s: 10 }, video: { fps, frames: 290, width: 1920, height: 1080 } };
const segments = [
  { segment_id: "one", source_start_frame: 10, source_end_frame: 100, timeline_start_frame: 0, framing: { scale: 1 } },
  { segment_id: "two", source_start_frame: 120, source_end_frame: 190, timeline_start_frame: 90, framing: { scale: 1.15 } },
];
const plan = { source_timebase: rate, timeline_timebase: rate, segments, chapters: [] };
const source = "/project/raw/A & B.mov";

test("delivery checks reject invalid source bounds and timeline gaps", () => {
  assert.equal(verifyEditPlan(plan, probe).frames, 160);
  const outOfBounds = { ...plan, segments: [segments[0], { ...segments[1], source_end_frame: 291 }] };
  const gap = { ...plan, segments: [segments[0], { ...segments[1], timeline_start_frame: 91 }] };
  assert.throws(() => verifyEditPlan(outOfBounds, probe), /invalid frame range/u);
  assert.throws(() => verifyEditPlan(gap, probe), /timeline offset/u);
});

test("FCPXML check reads the written file and catches clip timing drift", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "davinchi-qc-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "timeline.fcpxml");
  const xml = createFcpXml(plan, probe, { hostSourcePath: source, projectName: "Demo" });
  await writeFile(path, xml);
  assert.deepEqual(await verifyFcpXml(path, plan, source, 160), { clips: 2, imported_into_resolve: false });
  await writeFile(path, xml.replace('offset="0s"', 'offset="1s"'));
  await assert.rejects(verifyFcpXml(path, plan, source, 160), /clip ranges/u);
});

test("Resolve snapshot comparison normalizes the timeline start and rejects drift", () => {
  const origin = 108000;
  const result = {
    source_path: source,
    timeline_snapshot: {
      start_frame: origin,
      frame_rate: "29.97 DF",
      items: ["video", "audio"].flatMap((track) => segments.map((segment) => {
        const duration = segment.source_end_frame - segment.source_start_frame;
        return {
          track_type: track,
          start_frame: origin + segment.timeline_start_frame,
          end_frame: origin + segment.timeline_start_frame + duration,
          duration_frames: duration,
          source_start_frame: segment.source_start_frame,
          source_end_frame: segment.source_end_frame - 1,
          source_path: source,
        };
      })),
    },
  };
  assert.equal(verifyResolveSnapshot(result, plan, fps).segments, 2);
  result.timeline_snapshot.items[1].source_start_frame++;
  assert.throws(() => verifyResolveSnapshot(result, plan, fps), /Resolve video clip 2 differs/u);
});

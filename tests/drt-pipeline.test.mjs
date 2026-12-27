import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildEditorialView } from "../src/lib/editor.mjs";
import { writeJson } from "../src/lib/runtime.mjs";
import { gradeSamples } from "../src/lib/grade.mjs";
import { finishJob, finishScript } from "../src/lib/drt.mjs";
import { runReplan, runResume } from "../src/lib/pipeline.mjs";
import { jobWorkspace } from "../src/lib/workspace.mjs";
import { makeVerifiedJob, verifiedJobOptions } from "./verified-job-fixture.mjs";

test("SDR correction responds to exposure and gray cast with bounded gains", () => {
  const samples = (offset) => Buffer.from(Array.from({ length: 180 }, (_, i) =>
    [i + offset + 10, i + offset + 5, i + offset]).flat());
  const dark = gradeSamples(samples(0));
  const bright = gradeSamples(samples(60));
  assert.ok(dark.power[0] < bright.power[0]);
  assert.ok(dark.slope[0] < dark.slope[2]);
  assert.ok(dark.slope.every((gain) => gain >= 0.94 && gain < 1.1));
  assert.deepEqual(gradeSamples(Buffer.alloc(30)).slope, [1, 1, 1]);
});

test("data for the internal Resolve runner quotes arbitrary clip paths and chapter titles", async () => {
  const plan = {
    plan_id: "job", chapters: [{ timeline_start_frame: 0, title: 'a"\nb\\c' }],
    segments: [{ source_start_frame: 1, source_end_frame: 72, timeline_start_frame: 0, framing: { scale: 1.15 } }],
  };
  const job = finishJob(plan, { NodeIndex: 1 }, { video: { width: 1920, height: 1080, rotation: 90, fps: 24 } });
  assert.equal(job.height, 1920);
  assert.deepEqual(job.parts, [[1, 72, 0, 1.15]]);
  const script = await finishScript(job, '/source/"clip.mov', '/out/timeline.drt');
  assert.ok(script.includes(String.raw`a\034\010b\092c`));
  assert.ok(script.includes(String.raw`/source/\034clip.mov`));
  assert.match(script, /item:SetCDL/u);
  assert.match(script, /timeline:Export\(job.output, resolve.EXPORT_DRT\)/u);
});

for (const voice of ["ffmpeg", "fairlight"]) {
  test(`DRT ${voice} validates the handoff, never publishes missing media and retries offline`, verifiedJobOptions, async (t) => {
    const { workspace, root } = await makeVerifiedJob(t, {
      project: "native", words: [{ text: "One", start_s: 0.2, end_s: 0.5 }, { text: "two", start_s: 1.3, end_s: 1.8 }],
      rate: 30, duration: 2, frames: 60,
    });
    for (const [key, value] of Object.entries({
      RESOLVE_VOICE: voice, RESOLVE_WAIT_SECONDS: "0", WORKSPACE_RIGHTS_ATTESTED: "true",
    })) {
      const previous = process.env[key];
      process.env[key] = value;
      t.after(() => { if (previous == null) delete process.env[key]; else process.env[key] = previous; });
    }
    const job = JSON.parse(await readFile(workspace.manifestPath));
    const transcript = JSON.parse(await readFile(join(workspace.analysisPath, "transcript.normalized.json")));
    const observations = JSON.parse(await readFile(join(workspace.analysisPath, "observations.json")));
    const { phrases } = buildEditorialView(transcript, observations);
    await writeJson(join(workspace.planPath, "editorial-plan.json"), {
      provider: "openai", keep_ranges: [{ start_ms: 0, end_ms: 2000, phrase_ids: phrases.map((p) => p.id) }],
    });
    t.mock.method(globalThis, "fetch", async () => assert.fail("This revision must run offline"));
    await assert.rejects(runReplan(root, {
      project: "native", job: job.job_id, reuseEditorial: true, resolveMode: "drt", target: "resolve",
    }), /Waiting for Resolve export/u);
    const id = (await readdir(join(workspace.projectPath, ".work"))).find((name) => name !== workspace.jobId);
    const revision = jobWorkspace(root, "native", id);
    const resolve = join(revision.outputPath, "resolve");
    const script = await readFile(join(resolve, "finish.lua"), "utf8");
    const recipe = JSON.parse(await readFile(join(revision.resolvePath, "finish.json")));
    assert.equal(recipe.voice.sha256.length, 64);
    if (voice === "ffmpeg") {
      assert.equal(recipe.voice.sample_rate, 48000);
      assert.equal(recipe.voice.samples, 96000);
      assert.ok(script.includes(recipe.media_file));
    } else {
      assert.equal(recipe.media_file, null);
      assert.ok(script.includes("AI Edit - Dialogue Leveler"));
      assert.ok(script.includes(job.edit_media.path));
    }
    assert.equal((await readdir(join(root, ".work"))).includes("resolve-pending"), false);
    await assert.rejects(stat(join(revision.outputPath, "delivery.json")), /ENOENT/u);
    await writeFile(join(resolve, "timeline.drt"), "not a timeline");
    await assert.rejects(runResume(root, { project: "native", job: id }), /native DRT export/u);
    await assert.rejects(stat(join(workspace.projectPath, "project.json")), /ENOENT/u);
  });
}

import assert from "node:assert/strict";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { runResume } from "../src/lib/pipeline.mjs";
import { sha256, writeJson } from "../src/lib/runtime.mjs";
import { makeVerifiedJob, verifiedJobOptions } from "./verified-job-fixture.mjs";

const json = async path => JSON.parse(await readFile(path, "utf8"));

async function fixture(t, chapters = [], size = "480x270") {
  const { root, workspace: w } = await makeVerifiedJob(t, {
    project: "repair", words: [{ text: "Welcome.", start_s: 0.1, end_s: 1.8 }],
    rate: "30", frames: 60, duration: 2, captions: true, size,
  });
  await writeJson(join(w.planPath, "editorial-plan.json"), {
    keep_ranges: [{ start_ms: 0, end_ms: 2000, phrase_ids: ["phrase-000001"] }],
    remove_ranges: [], review_ranges: [], chapters,
  });
  const job = await json(w.manifestPath);
  job.settings.render_final = true;
  await writeJson(w.manifestPath, job);
  const resume = () => runResume(root, { project: w.projectSlug, job: w.jobId });
  async function interrupt() {
    const saved = await json(w.manifestPath);
    saved.state = "ready_to_publish";
    await writeJson(w.manifestPath, saved);
  }
  const validation = join(w.jobPath, "validation");
  const history = join(validation, "repair-history.json");
  const review = join(validation, "render-review.json");
  return { w, resume, interrupt, validation, history, review, render: join(w.outputPath, "final.mp4"),
    captions: join(w.outputPath, "captions.srt"), plan: join(w.planPath, "edit-plan.json") };
}

test("repairs preview cards once, backs up the render and keeps repeated sound flags visible", verifiedJobOptions, async t => {
  const f = await fixture(t, [{ start_ms: 0, title: "First" }, { start_ms: 800, title: "Second" }]);
  const delivery = await f.resume();
  const history = await json(f.history);
  assert.equal(history.job_id, f.w.jobId);
  assert.equal(history.passes.length, 2);
  const [first, second] = history.passes;
  assert.equal(first.repair.type, "trim_chapter_cards");
  assert.equal(first.repair.status, "applied");
  assert.equal(await sha256(join(f.validation, first.repair.backup)), first.inputs.media);
  assert.notEqual(first.inputs.media, second.inputs.media);
  assert.equal(await sha256(f.render), second.inputs.media);
  assert.equal((await json(f.plan)).chapters.length, 2);
  const original = await json(join(f.validation, first.report));
  const final = await json(f.review);
  assert.equal(original.windows.find(w => w.anchor === 24).overlays.length, 2);
  assert.equal(final.windows.find(w => w.anchor === 24).overlays.length, 1);
  assert.ok(original.findings.some(flag => flag.kind === "overlay_overlap"));
  assert.ok(!final.findings.some(flag => flag.kind === "overlay_overlap"));
  assert.ok(second.repeated.includes("audio_gap:0"));
  assert.ok(history.unresolved.includes("audio_gap:0"));
  assert.match(delivery.warnings.join(" "), /render-review.json/u);
  for (const [index, report] of [original, final].entries()) {
    const image = report.windows[0].frames[0].path;
    assert.ok(image.startsWith("render-frames/pass-" + (index + 1) + "/"));
    assert.ok((await stat(join(f.validation, image))).size > 0);
  }
  // Recover a crash between installing the verified preview and recording success.
  const before = await stat(f.render, { bigint: true });
  history.passes.pop();
  first.repair.status = "prepared";
  delete history.stop_reason;
  await writeJson(f.history, history);
  await rm(join(f.validation, second.report));
  await f.interrupt();
  await f.resume();
  assert.equal((await stat(f.render, { bigint: true })).mtimeNs, before.mtimeNs);
  const recovered = await json(f.history);
  assert.equal(recovered.passes[0].repair.status, "applied");
  assert.equal(recovered.passes.length, 2);
  assert.ok(!(await json(f.review)).findings.some(flag => flag.kind === "overlay_overlap"));
});

test("restores a missing requested SRT, verifies it and cannot reset the three-pass budget on resume", verifiedJobOptions, async t => {
  const f = await fixture(t);
  await f.resume();
  const [media, plan, srt] = await Promise.all([f.render, f.plan, f.captions].map(sha256));
  await f.interrupt();
  const legacy = await json(f.w.manifestPath);
  delete legacy.settings.captions; // Historical jobs requested captions by default.
  await writeJson(f.w.manifestPath, legacy);
  await rm(f.captions);
  const result = await f.resume();
  assert.equal(await sha256(f.captions), srt);
  assert.equal(await sha256(f.render), media);
  assert.equal(await sha256(f.plan), plan);
  const history = await json(f.history);
  assert.equal(history.passes.length, 3);
  assert.equal(history.passes[1].repair.type, "restore_captions");
  assert.equal(history.passes[1].repair.status, "applied");
  assert.ok(history.passes[1].findings.includes("caption_error:timeline"));
  assert.ok(!history.unresolved.includes("caption_error:timeline"));
  assert.equal(history.stop_reason, "pass_limit");
  assert.equal(result.render_review.passes, 3);
  assert.equal((await json(join(f.validation, "qc-report.json"))).checks.find(c => c.name === "captions").status, "passed");
  const inventory = await json(join(f.w.outputPath, "delivery.json"));
  assert.ok(inventory.outputs.includes("captions.srt"));
  assert.ok(!JSON.stringify(inventory).includes("Welcome."));
  await f.interrupt();
  await f.resume();
  assert.equal((await json(f.history)).passes.length, 3);
  await f.interrupt();
  await writeFile(f.captions, "manual edit");
  await assert.rejects(f.resume(), /three.*pass.*replan/iu);
  assert.equal(await readFile(f.captions, "utf8"), "manual edit");
  assert.equal((await json(f.history)).passes.length, 3);
});

test("manual subtitle changes survive review and unsupported issues stop immediately", verifiedJobOptions, async t => {
  const f = await fixture(t);
  await f.resume();
  await f.interrupt();
  await writeFile(f.captions, "manual subtitle");
  const result = await f.resume();
  const history = await json(f.history);
  assert.equal(history.passes.length, 2);
  assert.ok(history.passes.every(p => !p.repair));
  assert.equal(await readFile(f.captions, "utf8"), "manual subtitle");
  assert.ok(history.unresolved.some(id => id.startsWith("caption_error:")));
  assert.match(result.warnings.join(" "), /Caption export skipped/u);
  await f.interrupt();
  await f.resume();
  assert.deepEqual(await json(f.history), history);
  // An absent or truncated journal cannot silently reset the pass budget.
  const snapshot = await sha256(join(f.validation, history.passes[0].report));
  await f.interrupt();
  await writeJson(f.history, { ...history, passes: [] });
  await assert.rejects(f.resume(), /history.*replan/iu);
  await rm(f.history);
  await assert.rejects(f.resume(), /history.*replan/iu);
  assert.equal(await sha256(join(f.validation, history.passes[0].report)), snapshot);
});

async function interruptReview(f) {
  const blocker = join(f.validation, "render-frames");
  await writeJson(blocker, {});
  await assert.rejects(f.resume(), /render-frames/u);
  await rm(blocker);
}

test("an externally changed preview cannot be replaced after interrupted review", verifiedJobOptions, async t => {
  const f = await fixture(t, [{ start_ms: 0, title: "First" }, { start_ms: 800, title: "Second" }]);
  await interruptReview(f);
  // Append a valid, empty MP4 free box so the container stays playable.
  await writeFile(f.render, Buffer.from([0, 0, 0, 8, 102, 114, 101, 101]), { flag: "a" });
  const external = await sha256(f.render);
  const delivery = await f.resume();
  const history = await json(f.history);
  assert.equal(await sha256(f.render), external);
  assert.equal(history.passes[0].status, "failed");
  assert.ok(history.passes.every(p => !p.repair));
  assert.ok(history.unresolved.includes("overlay_overlap:24"));
  assert.match(delivery.warnings.join(" "), /render-review.json/u);
});

test("a portrait title that fits at a neighboring word break produces no skip warning", verifiedJobOptions, async t => {
  const title = "Summer workshop for digital artists";
  const f = await fixture(t, [{ start_ms: 0, title }], "160x288");
  await f.resume();
  const inventory = await json(join(f.w.outputPath, "delivery.json"));
  assert.equal(inventory.treatments.preview.chapter_cards, 1);
  assert.ok(!inventory.warnings?.some(warning => /chapter card/iu.test(warning)));
  const { windows } = await json(f.review);
  assert.equal(windows.find(w => w.anchor === 0).overlays[0].title, title);
});

test("an oversized preview title keeps its metadata and never triggers overlap repair, even on resume", verifiedJobOptions, async t => {
  const title = "W".repeat(100);
  const f = await fixture(t, [{ start_ms: 0, title: "First" }, { start_ms: 800, title }]);
  const delivery = await f.resume();
  assert.equal(delivery.treatments.preview.chapter_cards, 1);
  assert.deepEqual(delivery.treatments.preview.skipped_chapter_indices, [1]);
  assert.equal(delivery.treatments.fcpxml.chapter_markers, 2);
  assert.equal((await json(join(f.w.outputPath, "chapters.json"))).chapters[1].title, title);
  assert.ok((await readFile(delivery.fcpxml_path, "utf8")).includes(title));
  assert.match(await readFile(f.captions, "utf8"), /Welcome\./u);
  const report = await json(f.review);
  assert.ok(report.windows.every(w => w.overlays.length === 1 && w.overlays[0].chapter_index === 0));
  assert.ok(!report.findings.some(finding => finding.kind === "overlay_overlap"));
  assert.equal(delivery.render_review.passes, 1);
  const original = await sha256(f.render);
  await f.interrupt();
  const resumed = await f.resume();
  assert.equal(await sha256(f.render), original);
  assert.equal(resumed.render_review.passes, 1);
  const inventory = await json(join(f.w.outputPath, "delivery.json"));
  assert.deepEqual(inventory.warnings, delivery.warnings);
  assert.equal(inventory.warnings.filter(warning => /chapter card/iu.test(warning)).length, 1);
  assert.ok(!JSON.stringify(inventory).includes(title));
});

test("overlap repair trims up to the next visible card across an omitted chapter", verifiedJobOptions, async t => {
  const f = await fixture(t, [
    { start_ms: 0, title: "First" }, { start_ms: 400, title: "W".repeat(100) }, { start_ms: 800, title: "Second" },
  ]);
  const delivery = await f.resume();
  assert.deepEqual(delivery.render_review.repairs, ["trim_chapter_cards"]);
  assert.deepEqual(delivery.treatments.preview.skipped_chapter_indices, [1]);
  const { windows } = await json(f.review);
  assert.deepEqual(windows.find(w => w.anchor === 15).overlays.map(c => [c.chapter_index, c.last]), [[0, 23]]);
  assert.deepEqual(windows.find(w => w.anchor === 24).overlays.map(c => c.chapter_index), [2]);
  assert.ok(!windows.some(w => w.anchor === 12));
});

test("resume declines a visibility change before encoding the repair", verifiedJobOptions, async t => {
  const f = await fixture(t, [
    { start_ms: 0, title: "First" }, { start_ms: 800, title: "Second" }, { start_ms: 1500, title: "Third" },
  ]);
  await interruptReview(f);
  const original = await sha256(f.render);
  const job = await json(f.w.manifestPath);
  // Simulate a previous layout that omitted the third card. The staged render fits all three.
  job.delivery.treatments.preview.chapter_cards = 2;
  job.delivery.treatments.preview.skipped_chapter_indices = [2];
  await writeJson(f.w.manifestPath, job);

  const delivery = await f.resume();
  const history = await json(f.history);
  const pass = history.passes.find(pass => pass.repair?.type === "trim_chapter_cards");
  assert.equal(pass?.repair.status, "declined");
  assert.match(pass.repair.reason, /change which chapter cards are visible/u);
  const directory = join(f.validation, "repairs", String(pass.number));
  await assert.rejects(stat(join(directory, "candidate.mp4")), { code: "ENOENT" });
  await assert.rejects(stat(join(directory, "original.mp4")), { code: "ENOENT" });
  assert.equal(await sha256(f.render), original);
  assert.deepEqual(delivery.render_review.repairs, []);
  assert.ok(history.unresolved.includes("overlay_overlap:24"));
  assert.ok((await json(f.review)).findings.some(flag => flag.kind === "overlay_overlap"));
});

test("a legacy preview with no saved layout gets reviewed without changing the picture", verifiedJobOptions, async t => {
  const f = await fixture(t, [{ start_ms: 0, title: "First" }, { start_ms: 800, title: "Second" }]);
  await interruptReview(f);
  const original = await sha256(f.render);
  const job = await json(f.w.manifestPath);
  delete job.delivery.treatments;
  await writeJson(f.w.manifestPath, job);
  const delivery = await f.resume();
  assert.equal(await sha256(f.render), original);
  assert.deepEqual(delivery.render_review.repairs, []);
  assert.ok((await json(f.review)).findings.some(flag => flag.kind === "overlay_overlap"));
});

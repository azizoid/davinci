import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import * as checks from "../src/lib/delivery-checks.mjs";
import { verifyEditPlan, verifyFcpXml, verifyResolveSnapshot } from "../src/lib/delivery-checks.mjs";
import { createFcpXml } from "../src/lib/fcpxml.mjs";
import { runResume } from "../src/lib/pipeline.mjs";
import { buildEditPlan, buildObservations, buildSrt } from "../src/lib/plan.mjs";
import { writeJson } from "../src/lib/runtime.mjs";
import { makeVerifiedJob, verifiedJobOptions } from "./verified-job-fixture.mjs";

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

test("accepts rounded milliseconds at the exact one-frame picture-duration limit", () => {
  for (const [frames, endMs] of [[29, 968], [31, 1034]]) {
    const media = {
      format: { duration_s: frames / fps },
      video: { fps, fps_expression: rate, frames },
      audio: { sample_rate: 48000 },
    };
    const transcript = { words: [] };
    const { editPlan } = buildEditPlan(transcript, buildObservations(transcript, media), media, { jobId: "rounded-boundary" });
    const timing = { duration_s: (frames - 1) / fps };
    assert.equal(editPlan.segments[0].source_end_ms, endMs);
    const checked = verifyEditPlan(editPlan, media, timing);
    assert.equal(checked.frames, frames);
    assert.equal(checked.covers_whole_picture, true);
    assert.throws(() => verifyEditPlan(editPlan, media, { duration_s: timing.duration_s - 0.0001 }), /more than one frame/u);
    editPlan.segments[0].source_end_ms = endMs + 1;
    assert.throws(() => verifyEditPlan(editPlan, media, timing), /not represented within one frame/u);
  }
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

test("validates the sequence, source, framing and chapters of a rotated Final Cut bundle", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "davinchi-fcpxml-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "Info.fcpxml");
  const media = { ...probe, video: { ...probe.video, rotation: -90 } };
  const edit = { ...plan, chapters: [{ segment_index: 1, source_frame: 125, title: 'A & "B"' }] };
  const xml = createFcpXml(edit, media, { hostSourcePath: source, projectName: "Rotated" });
  assert.match(xml, /<format id="r1" [^>]*width="1080" height="1920"/u);
  assert.match(xml, /<sequence format="r1"/u);
  assert.match(xml, /<format id="r3" [^>]*width="1920" height="1080"/u);
  const check = () => verifyFcpXml(undefined, edit, source, 160, path, media);
  await writeFile(path, xml);
  assert.equal((await check()).clips, 2);
  for (const [needle, replacement, error] of [
    ["</spine>", "", /Malformed FCPXML/u],
    ['frameDuration="1001/30000s"', 'frameDuration="1/25s"', /frame rate/u],
    ['sequence format="r1"', 'sequence format="missing"', /format reference/u],
    ['sequence format="r1"', 'sequence format="r3"', /dimensions/u],
    ['width="1080"', 'width="1920"', /dimensions/u],
    [/<adjust-transform [^>]+\/>/u, "", /framing/u],
    [/<chapter-marker [^>]+\/>/u, "", /chapter markers/u],
    ['value="A &amp;', 'value="C &amp;', /chapter markers/u],
    ["<!DOCTYPE fcpxml>", '<!DOCTYPE fcpxml SYSTEM "file:///unused">', /doctype/u],
  ]) {
    const damaged = xml.replace(needle, replacement);
    assert.notEqual(damaged, xml);
    await writeFile(path, damaged);
    await assert.rejects(check(), error);
  }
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

const captionProbe = { ...probe, format: { duration_s: 3.003 }, video: { ...probe.video, width: 160, height: 90, fps_expression: rate, frames: 90 }, audio: { sample_rate: 48000 } };
const captionPlan = {
  ...plan,
  schema_version: "1.1",
  plan_id: "caption-job",
  segments: [
    { ...segments[0], source_start_frame: 0, source_end_frame: 30, source_start_ms: 0, source_end_ms: 1001, timeline_start_frame: 0 },
    { ...segments[1], source_start_frame: 60, source_end_frame: 90, source_start_ms: 2002, source_end_ms: 3003, timeline_start_frame: 30 },
  ],
};
const captionTranscript = { words: [
  { id: "repeat-1", text: "again", start_s: 0.21, end_s: 0.32 },
  { id: "repeat-2", text: "again", start_s: 0.5, end_s: 0.62 },
  { id: "punctuation", text: "!", start_s: 0.8, end_s: 1.001 },
  { id: "removed", text: "extra", start_s: 1.3, end_s: 1.45 },
  { id: "last", text: "Done.", start_s: 2.102, end_s: 2.202 },
] };
const validSrt = `1
00:00:00,200 --> 00:00:01,001
again again !

2
00:00:01,068 --> 00:00:01,201
Done.
`;

async function tempSrt(t, content) {
  const root = await mkdtemp(join(tmpdir(), "davinchi-caption-file-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "captions.srt");
  await writeFile(path, content);
  return path;
}

test("rejects an empty SRT for a spoken edit", async (t) => {
  const path = await tempSrt(t, "");
  await assert.rejects(async () => checks.verifyCaptions(path, captionTranscript, captionPlan, captionProbe), /Caption file ends before/u);
});

test("rejects a word whose endpoints map into different clips across a hole", async (t) => {
  const transcript = { words: [{ id: "across-cut", text: "fragment", start_s: 0.95, end_s: 2.05 }] };
  const path = await tempSrt(t, "");
  await assert.rejects(async () => checks.verifyCaptions(path, transcript, captionPlan, captionProbe), /across-cut.*950.*2050/u);
});

test("captions an uninterrupted word once across adjoining crop segments", async (t) => {
  const transcript = { words: [{ id: "across-crop", text: "Unbroken!", start_s: 0.95, end_s: 2.05 }] };
  const adjacent = { ...captionPlan, segments: [captionPlan.segments[0], { ...captionPlan.segments[1], source_start_frame: 30 }] };
  const srt = buildSrt(transcript, adjacent, captionProbe);
  assert.match(srt, /00:00:00,934 --> 00:00:02,069/u);
  assert.equal(srt.match(/Unbroken!/gu)?.length, 1);
  const path = await tempSrt(t, srt);
  assert.equal((await checks.verifyCaptions(path, transcript, adjacent, captionProbe)).words, 1);
});

test("overlapping words keep the caption visible through the latest ending word", async (t) => {
  const transcript = { words: [
    { id: "sustained", text: "Sustained", start_s: 1, end_s: 2 },
    { id: "yes", text: "yes", start_s: 1.2, end_s: 1.4 },
  ] };
  const full = { ...captionPlan, segments: [{ ...captionPlan.segments[0], source_end_frame: 90 }] };
  const srt = buildSrt(transcript, full, captionProbe);
  assert.equal(srt, "1\n00:00:00,968 --> 00:00:02,002\nSustained yes\n");
  const path = await tempSrt(t, srt);
  assert.deepEqual(await checks.verifyCaptions(path, transcript, full, captionProbe), { words: 2, cues: 1 });
  await writeFile(path, srt.replace("00:00:02,002", "00:00:01,401"));
  await assert.rejects(checks.verifyCaptions(path, transcript, full, captionProbe), /Caption cue 1 times differ/u);
});

test("checks repeats, punctuation, and the half-open end of a word against the actual SRT", async (t) => {
  const path = await tempSrt(t, validSrt);
  assert.deepEqual(await checks.verifyCaptions(path, captionTranscript, captionPlan, captionProbe), { words: 4, cues: 2 });
  const generated = buildSrt(captionTranscript, captionPlan, captionProbe);
  assert.equal(generated, validSrt);
});

test("permits an empty SRT for an entirely silent kept section", async (t) => {
  const silent = { ...captionPlan, segments: [{ ...captionPlan.segments[0], source_start_frame: 2, source_end_frame: 4 }] };
  const path = await tempSrt(t, "");
  assert.equal(buildSrt(captionTranscript, silent, captionProbe), "");
  assert.deepEqual(await checks.verifyCaptions(path, captionTranscript, silent, captionProbe), { words: 0, cues: 0 });
});

test("rejects nonpositive, unordered or out-of-bounds cues", async (t) => {
  for (const [label, invalidSrt] of [
    ["zero duration", validSrt.replace("00:00:01,001", "00:00:00,200")],
    ["cue overlap", validSrt.replace("00:00:01,068", "00:00:00,999")],
    ["out of bounds", validSrt.replace("00:00:01,201", "00:00:02,003")],
  ]) {
    await t.test(label, async (t) => {
      const path = await tempSrt(t, invalidSrt);
      await assert.rejects(async () => checks.verifyCaptions(path, captionTranscript, captionPlan, captionProbe), /caption.*time/iu);
    });
  }
});

async function captionJob(t, { captions } = { captions: true }) {
  const { root, workspace } = await makeVerifiedJob(t, {
    project: "caption-project", words: captionTranscript.words, rate, frames: 90, duration: 3.003, captions,
  });
  await writeJson(join(workspace.planPath, "editorial-plan.json"), {
    keep_ranges: [
      { start_ms: 0, end_ms: 1001, phrase_ids: ["phrase-000001"], reason: "Keep opening", confidence: 1 },
      { start_ms: 2002, end_ms: 3003, phrase_ids: ["phrase-000003"], reason: "Keep closing", confidence: 1 },
    ],
    remove_ranges: [], review_ranges: [], chapters: [],
  });
  return { root, workspace, resume: () => runResume(root, { project: workspace.projectSlug, job: workspace.jobId }) };
}

test("delivers an edit without generating captions by default", verifiedJobOptions, async (t) => {
  const { workspace, resume } = await captionJob(t, {});
  const delivery = await resume();
  const manifest = JSON.parse(await readFile(workspace.manifestPath, "utf8"));
  const output = JSON.parse(await readFile(join(workspace.outputPath, "delivery.json"), "utf8"));
  assert.equal(delivery.status, "handoff_ready");
  assert.equal(manifest.settings.captions, false);
  assert.ok(output.outputs.includes("resolve/timeline.fcpxml"));
  assert.ok(!output.outputs.includes("captions.srt"));
  await assert.rejects(readFile(join(workspace.outputPath, "captions.srt")), { code: "ENOENT" });
});

test("resuming a legacy job without a saved target or delivery keeps the Resolve-only export", verifiedJobOptions, async (t) => {
  const { workspace, resume } = await captionJob(t);
  const job = JSON.parse(await readFile(workspace.manifestPath, "utf8"));
  delete job.settings.export_target;
  await writeJson(workspace.manifestPath, job);
  const delivery = await resume();
  assert.ok(delivery.fcpxml_path);
  assert.equal(delivery.final_cut_pro_path, undefined);
  const inventory = JSON.parse(await readFile(join(workspace.outputPath, "delivery.json"), "utf8"));
  assert.ok(!inventory.outputs.includes("final-cut-pro/timeline.fcpxmld"));
});

test("writes and verifies opted-in captions when the first assembly compiles", verifiedJobOptions, async (t) => {
  const { workspace, resume } = await captionJob(t);
  const delivery = await resume();
  assert.equal(delivery.status, "handoff_ready");
  const report = JSON.parse(await readFile(join(workspace.jobPath, "validation", "qc-report.json"), "utf8"));
  assert.equal(report.status, "passed");
  assert.deepEqual(report.checks.find(({ name }) => name === "captions"), { name: "captions", status: "passed", words: 4, cues: 2 });
  // The new assembly retains two frames after "!" before the omission.
  const paddedSrt = validSrt.replace("00:00:01,068 --> 00:00:01,201", "00:00:01,134 --> 00:00:01,268");
  assert.equal(await readFile(join(workspace.outputPath, "captions.srt"), "utf8"), paddedSrt);
  const output = JSON.parse(await readFile(join(workspace.outputPath, "delivery.json"), "utf8"));
  assert.ok(output.outputs.includes("captions.srt"));
});

async function assertOptionalCaptionWarning(workspace, delivery) {
  assert.equal(delivery.status, "handoff_ready");
  assert.match(JSON.stringify(delivery.warnings), /caption/iu);
  const report = JSON.parse(await readFile(join(workspace.jobPath, "validation", "qc-report.json"), "utf8"));
  assert.equal(report.status, "passed");
  assert.equal(report.checks.find(({ name }) => name === "captions")?.status, "warning");
  const output = JSON.parse(await readFile(join(workspace.outputPath, "delivery.json"), "utf8"));
  assert.ok(output.outputs.includes("resolve/timeline.fcpxml"));
  assert.ok(!output.outputs.includes("captions.srt"));
  assert.match(await readFile(join(workspace.outputPath, "resolve", "timeline.fcpxml"), "utf8"), /<fcpxml/u);
  const project = JSON.parse(await readFile(join(workspace.projectPath, "project.json"), "utf8"));
  assert.equal(project.latest_job_id, workspace.jobId);
}

test("publishes even if an opted-in SRT cannot be written", verifiedJobOptions, async (t) => {
  const { workspace, resume } = await captionJob(t);
  await mkdir(join(workspace.outputPath, "captions.srt"), { recursive: true });
  await assertOptionalCaptionWarning(workspace, await resume());
});

test("publishes an unfinished saved assembly with a caption warning when the SRT is malformed", verifiedJobOptions, async (t) => {
  const mutations = {
    empty: "",
    "missing repeated word": validSrt.replace("again again", "again"),
    "shifted cue": validSrt.replace("00:00:00,200", "00:00:00,400"),
    "added removed word": validSrt.replace("again again", "again again extra"),
  };
  for (const [label, content] of Object.entries(mutations)) {
    await t.test(label, async (t) => {
      const { workspace, resume } = await captionJob(t);
      const savedPath = join(workspace.planPath, "edit-plan.json");
      await writeJson(savedPath, { ...captionPlan, plan_id: workspace.jobId });
      const saved = await readFile(savedPath, "utf8");
      await mkdir(workspace.outputPath, { recursive: true });
      const captionPath = join(workspace.outputPath, "captions.srt");
      await writeFile(captionPath, content);
      const delivery = await resume();
      await assertOptionalCaptionWarning(workspace, delivery);
      assert.equal(await readFile(savedPath, "utf8"), saved);
    });
  }
});

test("drops stale optional captions before publishing an unfinished recorded delivery", verifiedJobOptions, async (t) => {
  const { workspace, resume } = await captionJob(t);
  const job = JSON.parse(await readFile(workspace.manifestPath, "utf8"));
  job.state = "ready_to_publish";
  job.delivery = { job_id: job.job_id, status: "handoff_ready" };
  delete job.settings.export_target;
  await writeJson(workspace.manifestPath, job);
  const saved = { ...captionPlan, plan_id: workspace.jobId };
  await writeJson(join(workspace.planPath, "edit-plan.json"), saved);
  const resolvePath = join(workspace.outputPath, "resolve");
  await mkdir(resolvePath, { recursive: true });
  await writeFile(join(workspace.outputPath, "captions.srt"), "");
  await writeJson(join(workspace.outputPath, "delivery.json"), {
    schema_version: "1.0", job_id: job.job_id, status: "handoff_ready", mode: "fcpxml",
    outputs: ["captions.srt", "chapters.json", "resolve/timeline.fcpxml"],
  });
  const hostSourcePath = join(workspace.projectPath, job.edit_media.path);
  await writeFile(join(resolvePath, "timeline.fcpxml"), createFcpXml(saved, captionProbe, { hostSourcePath, projectName: "Fixture" }));
  const outputCheck = { name: "fcpxml_handoff", status: "passed", clips: 2, imported_into_resolve: false };
  const reportPath = join(workspace.jobPath, "validation", "qc-report.json");
  await writeJson(reportPath, { schema_version: "1.0", job_id: job.job_id, status: "passed", checks: [outputCheck] });

  await assertOptionalCaptionWarning(workspace, await resume());
  const report = JSON.parse(await readFile(reportPath, "utf8"));
  assert.deepEqual(report.checks.find(({ name }) => name === "fcpxml_handoff"), outputCheck);
});

test("rejects a partial-word saved assembly with captions disabled", verifiedJobOptions, async (t) => {
  const { root, workspace } = await makeVerifiedJob(t, {
    project: "broken-assembly", rate, frames: 90, duration: 3.003, captions: false,
    words: [{ text: "Across", start_s: 0.95, end_s: 2.05 }],
  });
  await writeJson(join(workspace.planPath, "editorial-plan.json"), {
    keep_ranges: [{ start_ms: 0, end_ms: 3003, phrase_ids: ["phrase-000001"], reason: "Keep it whole", confidence: 1 }],
    remove_ranges: [], review_ranges: [], chapters: [],
  });
  await writeJson(join(workspace.planPath, "edit-plan.json"), { ...captionPlan, plan_id: workspace.jobId });
  await assert.rejects(runResume(root, { project: workspace.projectSlug, job: workspace.jobId }),
    /partial.*transcript-token-000001.*950.*2050/isu);
  const report = JSON.parse(await readFile(join(workspace.jobPath, "validation", "qc-report.json"), "utf8"));
  assert.equal(report.status, "failed");
  assert.ok(report.checks.some(({ name, status }) => name !== "captions" && status === "failed"));
  await assert.rejects(readFile(join(workspace.outputPath, "resolve", "timeline.fcpxml")), { code: "ENOENT" });
  await assert.rejects(readFile(join(workspace.projectPath, "project.json")), { code: "ENOENT" });
});

test("leaves an existing historical delivery and its captions intact", verifiedJobOptions, async (t) => {
  const { workspace, resume } = await captionJob(t);
  const { final_cut_pro_path } = await resume();
  await rm(final_cut_pro_path, { recursive: true });
  const manifest = JSON.parse(await readFile(workspace.manifestPath, "utf8"));
  delete manifest.settings.captions;
  delete manifest.settings.export_target;
  delete manifest.delivery.final_cut_pro_path;
  await writeJson(workspace.manifestPath, manifest);
  const outputPath = join(workspace.outputPath, "delivery.json");
  const inventory = JSON.parse(await readFile(outputPath, "utf8"));
  inventory.outputs = inventory.outputs.filter((entry) => entry !== "final-cut-pro/timeline.fcpxmld");
  await writeJson(outputPath, inventory);
  const savedOutput = await readFile(outputPath, "utf8");
  const captionPath = join(workspace.outputPath, "captions.srt");
  await writeFile(captionPath, "historic subtitle content");

  assert.deepEqual(await resume(), manifest.delivery);
  assert.equal(await readFile(outputPath, "utf8"), savedOutput);
  assert.equal(await readFile(captionPath, "utf8"), "historic subtitle content");
});

test("rechecks the Final Cut Pro bundle when resuming publication", verifiedJobOptions, async (t) => {
  const { workspace, resume } = await captionJob(t);
  const delivery = await resume();
  const manifest = JSON.parse(await readFile(workspace.manifestPath, "utf8"));
  const xmlPath = join(delivery.final_cut_pro_path, "Info.fcpxml");
  const xml = await readFile(xmlPath, "utf8");
  manifest.state = "ready_to_publish";
  await writeJson(workspace.manifestPath, manifest);
  await writeFile(xmlPath, xml.replace("<event ", '<event uid="stale" '));
  await assert.rejects(resume(), /Final Cut Pro bundle differs/u);
  await rm(xmlPath);
  await assert.rejects(resume(), /Info\.fcpxml/u);
  await writeFile(xmlPath, xml);
  assert.deepEqual(await resume(), delivery);
});

test("rechecks saved output artifacts before publishing an unfinished recorded delivery", verifiedJobOptions, async (t) => {
  for (const [check, mode, renderFinal, file] of [
    ["fcpxml_handoff", "fcpxml", false, /timeline\.fcpxml/u],
    ["resolve_project_export", "bridge", false, /\.drp/u],
    ["preview_render", "fcpxml", true, /final\.mp4/u],
    ["resolve_render", "bridge", true, /final\.mp4/u],
  ]) {
    await t.test(check, async (t) => {
      const { workspace, resume } = await captionJob(t);
      const job = JSON.parse(await readFile(workspace.manifestPath, "utf8"));
      job.state = "ready_to_publish";
      job.settings.resolve_mode = mode;
      delete job.settings.export_target;
      job.settings.render_final = renderFinal;
      job.delivery = { job_id: job.job_id, status: "handoff_ready", mode };
      await writeJson(workspace.manifestPath, job);
      const saved = { ...captionPlan, plan_id: workspace.jobId };
      await writeJson(join(workspace.planPath, "edit-plan.json"), saved);
      const resolvePath = join(workspace.outputPath, "resolve");
      await mkdir(resolvePath, { recursive: true });
      await writeFile(join(workspace.outputPath, "captions.srt"), validSrt);
      if (check !== "fcpxml_handoff") {
        const hostSourcePath = join(workspace.projectPath, job.edit_media.path);
        const xml = createFcpXml(saved, captionProbe, { hostSourcePath, projectName: "Fixture" });
        await writeFile(join(resolvePath, "timeline.fcpxml"), xml);
      }
      if (check === "resolve_render") {
        await writeFile(join(resolvePath, `AI Edit - ${workspace.jobId}.drp`), "project export fixture");
      }

      const review = join(workspace.jobPath, "validation/render-review.json");
      if (renderFinal) {
        await writeJson(review, { status: "no_flags" });
        await writeJson(join(workspace.jobPath, "validation/qc-report.json"), {
          job_id: job.job_id, status: "passed", checks: [{ name: "render_review", status: "passed" }],
        });
      }
      await assert.rejects(resume(), file);
      if (renderFinal) assert.equal(JSON.parse(await readFile(review, "utf8")).status, "pending");
      const report = JSON.parse(await readFile(join(workspace.jobPath, "validation", "qc-report.json"), "utf8"));
      assert.equal(report.status, "failed");
      assert.equal(report.checks.find(({ name }) => name === "captions")?.status, "passed");
      assert.equal(report.checks.find(({ name }) => name === check)?.status, "failed");
      if (renderFinal) assert.ok(!report.checks.some(c => c.name === "render_review"));
      await assert.rejects(readFile(join(workspace.projectPath, "project.json")), { code: "ENOENT" });
    });
  }
});

test("a failed first review resumes from the verified render without rewriting it", verifiedJobOptions, async t => {
  const { workspace, resume } = await captionJob(t);
  const job = JSON.parse(await readFile(workspace.manifestPath, "utf8"));
  job.settings.render_final = true;
  await writeJson(workspace.manifestPath, job);
  const directory = join(workspace.jobPath, "validation");
  await mkdir(directory, { recursive: true });
  const blocker = join(directory, "render-frames");
  await writeFile(blocker, "prevent evidence collection");
  await assert.rejects(resume(), /render-frames/u);
  const failed = JSON.parse(await readFile(workspace.manifestPath, "utf8"));
  assert.equal(failed.last_successful_state, "render_verified");
  assert.equal(failed.delivery?.status, "preview_verified");
  await assert.rejects(readFile(join(workspace.projectPath, "project.json")), { code: "ENOENT" });
  const render = join(workspace.outputPath, "final.mp4");
  const before = await stat(render, { bigint: true });
  await rm(blocker);
  await writeFile(join(workspace.outputPath, "captions.srt"), "");
  const result = await resume();
  assert.ok(result.render_review.windows > 0);
  const review = JSON.parse(await readFile(join(directory, "render-review.json"), "utf8"));
  const missing = review.findings.find(f => f.kind === "caption_error");
  assert.equal(missing.window, 6);
  assert.ok(review.windows.some(w => w.anchor === missing.window));
  assert.equal((await stat(render, { bigint: true })).mtimeNs, before.mtimeNs);
});

test("media failures invalidate review only for unfinished render jobs", verifiedJobOptions, async t => {
  const { workspace, resume } = await captionJob(t);
  const job = JSON.parse(await readFile(workspace.manifestPath, "utf8"));
  job.settings.render_final = true;
  const review = join(workspace.jobPath, "validation/render-review.json");
  const qc = join(workspace.jobPath, "validation/qc-report.json");
  for (const [state, key] of [["delivered", "source"], ["ready_to_publish", "source"], ["ready_to_publish", "edit_media"]]) {
    const saved = structuredClone(job);
    saved.state = state;
    saved.delivery = { job_id: job.job_id, render_review: { review_status: "no_flags" } };
    saved[key].sha256 = "0".repeat(64);
    await writeJson(workspace.manifestPath, saved);
    await writeJson(review, { job_id: job.job_id, status: "no_flags" });
    await writeJson(qc, { job_id: job.job_id, status: "passed", checks: [{ name: "render_review", status: "passed" }] });
    await assert.rejects(resume(), key === "source" ? /original media/u : /editing media/u);
    const completed = state === "delivered";
    const report = JSON.parse(await readFile(qc, "utf8"));
    assert.equal(report.status, completed ? "passed" : "pending");
    assert.equal(report.checks.length, completed ? 1 : 0);
    assert.equal(JSON.parse(await readFile(review, "utf8")).status, completed ? "no_flags" : "pending");
    assert.equal(Boolean(JSON.parse(await readFile(workspace.manifestPath, "utf8")).delivery.render_review), completed);
  }
});

test("caption validation supplies the cue index independently of the warning text", () => {
  const cues = [{ number: "1", start_ms: 20, end_ms: 40, extraTimes: [], text: "wrong" }];
  assert.throws(() => checks.verifyCaptionCues(cues, captionTranscript, captionPlan, captionProbe), { cueIndex: 0 });
});

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { submitFinalCutImport } from "../host/final-cut.mjs";
import { createFcpXml, FINAL_CUT_BUNDLE } from "../src/lib/fcpxml.mjs";
import { fileExists, sha256, writeJson, writeText } from "../src/lib/runtime.mjs";
import { jobWorkspace } from "../src/lib/workspace.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "Final Cut & монтаж "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = "канал";
  const jobId = "канал-123";
  const workspace = jobWorkspace(root, project, jobId);
  const libraryPath = join(root, "Мои видео & edits.fcpbundle");
  const source = { path: "raw/дубль #1.mov" };
  const hostSourcePath = join(workspace.projectPath, source.path);
  await writeText(hostSourcePath, "media");
  source.sha256 = await sha256(hostSourcePath);
  const bundle = join(workspace.outputPath, FINAL_CUT_BUNDLE);
  const job = {
    schema_version: "1.0", project_id: project, job_id: jobId, state: "delivered",
    settings: { dry_run: false }, source, edit_media: { ...source, source_sha256: source.sha256, kind: "original" },
    delivery: { job_id: jobId, final_cut_pro_path: bundle, status: "handoff_ready" },
  };
  const plan = { plan_id: jobId, timeline_timebase: "25/1",
    segments: [{ source_start_frame: 0, source_end_frame: 25, timeline_start_frame: 0, framing: { scale: 1 } }] };
  const probe = { video: { width: 1280, height: 720, frames: 25 } };
  const xml = createFcpXml(plan, probe, { hostSourcePath, projectName: `AI Edit - ${jobId}` });
  const published = join(bundle, "Info.fcpxml");
  const qc = join(workspace.jobPath, "validation", "qc-report.json");
  await writeText(published, xml);
  await writeJson(workspace.manifestPath, job);
  await writeJson(join(workspace.planPath, "edit-plan.json"), plan);
  await writeJson(join(workspace.analysisPath, "media-probe.json"), probe);
  await writeJson(qc, { job_id: jobId, status: "passed", checks: [{ name: "fcpxml_handoff", status: "passed" }] });
  return { options: { root, project, jobId, libraryPath }, workspace, job, qc, published, xml, hostSourcePath };
}

test("the Mac sends a separate targeted bundle once, without changing media links or exposing API keys", async (t) => {
  const { options, workspace, published, xml } = await fixture(t);
  const launch = t.mock.fn(async (command, args, { env }) => {
    assert.equal(command, "/usr/bin/open");
    assert.deepEqual(Object.keys(env).sort(), ["HOME", "PATH"]);
    assert.deepEqual(args, ["-a", "Final Cut Pro", join(workspace.jobPath, "final-cut-pro", "import.fcpxmld")]);
    const sent = await readFile(join(args[2], "Info.fcpxml"), "utf8");
    const libraryURL = pathToFileURL(options.libraryPath).href.replaceAll("&", "&amp;");
    assert.ok(sent.includes(`<option key="library location" value="${libraryURL}" />`));
    assert.ok(sent.includes('<option key="copy assets" value="0" />'));
    assert.ok(sent.indexOf("<import-options>") < sent.indexOf("<resources>"));
    assert.equal(sent.replace(/  <import-options>.*?<\/import-options>\n/su, ""), xml);
    await assert.rejects(submitFinalCutImport(options, launch), /in progress/u);
  });
  const result = await submitFinalCutImport(options, launch);
  assert.equal(result.status, "submitted");
  assert.equal(result.projectName, `AI Edit - ${options.jobId}`);
  assert.equal((await submitFinalCutImport(options, launch)).status, "already_submitted");
  assert.equal(launch.mock.callCount(), 1);
  assert.equal(await readFile(published, "utf8"), xml);
  assert.equal(await fileExists(options.libraryPath), false);
  await submitFinalCutImport({ ...options, retry: true }, launch);
  assert.equal(launch.mock.callCount(), 2);
});

test("a failed launch can be retried without another edit", async (t) => {
  const { options } = await fixture(t);
  await assert.rejects(submitFinalCutImport(options, async () => { throw new Error("Missing app"); }), /Missing app/u);
  assert.equal((await submitFinalCutImport(options, async () => {})).status, "submitted");
});

test("rejects dry, pending, foreign, Resolve-only or unverified jobs before requesting an import", async (t) => {
  const { options, workspace, job, qc } = await fixture(t);
  const launch = t.mock.fn();
  for (const change of [
    { settings: { dry_run: true } }, { state: "awaiting_codex" }, { job_id: "other" },
    { delivery: { ...job.delivery, job_id: "another" } }, { delivery: { ...job.delivery, project_id: "another" } },
    { delivery: { job_id: job.job_id, fcpxml_path: "resolve/timeline.fcpxml" } },
  ]) {
    await writeJson(workspace.manifestPath, { ...job, ...change });
    await assert.rejects(submitFinalCutImport(options, launch), /delivery|manifest/u);
  }
  await writeJson(workspace.manifestPath, job);
  await writeJson(qc, { status: "passed", job_id: job.job_id, checks: [] });
  await assert.rejects(submitFinalCutImport(options, launch), /checks/u);
  assert.equal(launch.mock.callCount(), 0);
});

test("rejects unsafe paths, modified exports and changed media", async (t) => {
  const { options, published, xml, hostSourcePath } = await fixture(t);
  const launch = t.mock.fn();
  await assert.rejects(submitFinalCutImport({ ...options, project: "../elsewhere" }, launch), /slug/u);
  await assert.rejects(submitFinalCutImport({ ...options, jobId: "../other" }, launch), /job ID/u);
  await assert.rejects(submitFinalCutImport({ ...options, libraryPath: "local.fcpbundle" }, launch), /absolute/u);
  await writeText(published, xml.replace("<resources>", "<import-options /><resources>"));
  await assert.rejects(submitFinalCutImport(options, launch), /no longer matches/u);
  await writeText(published, xml);
  await writeText(hostSourcePath, "changed");
  await assert.rejects(submitFinalCutImport(options, launch), /original media/u);
  assert.equal(launch.mock.callCount(), 0);
});

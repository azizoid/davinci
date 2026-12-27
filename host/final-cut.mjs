import { mkdir, readFile, rmdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

import { createFcpXml, FINAL_CUT_BUNDLE } from "../src/lib/fcpxml.mjs";
import { fileExists, run, slugify, writeJson, writeText } from "../src/lib/runtime.mjs";
import { jobIdentifiers, jobWorkspace, readJob, verifyJobEditMedia, verifyJobSource } from "../src/lib/workspace.mjs";

const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));

async function prepareImport(workspace, job, libraryPath) {
  const bundle = join(workspace.outputPath, FINAL_CUT_BUNDLE);
  if (job.state !== "delivered" || job.settings?.dry_run !== false || job.delivery?.final_cut_pro_path !== bundle) {
    throw new Error("Expected a completed Final Cut Pro delivery on this Mac.");
  }
  const report = await readJson(join(workspace.jobPath, "validation", "qc-report.json"));
  if (report.job_id !== workspace.jobId || report.status !== "passed"
    || !report.checks.some((check) => check.name === "fcpxml_handoff" && check.status === "passed")) {
    throw new Error("Final Cut Pro timeline checks did not pass for this job.");
  }
  // Only Final Cut Pro should create a library package. A missing parent can mean a disconnected drive.
  if (!isAbsolute(libraryPath) || !libraryPath.endsWith(".fcpbundle") || !(await stat(dirname(libraryPath))).isDirectory()) {
    throw new Error("FINAL_CUT_LIBRARY must be an absolute .fcpbundle path in an existing folder.");
  }
  const plan = await readJson(join(workspace.planPath, "edit-plan.json"));
  const probe = await readJson(join(workspace.analysisPath, "media-probe.json"));
  const { projectName } = jobIdentifiers(workspace, job.edit_media);
  const options = { projectName, hostSourcePath: join(workspace.projectPath, job.edit_media.path) };
  const published = await readFile(join(bundle, "Info.fcpxml"), "utf8");
  if (plan.plan_id !== workspace.jobId || published !== createFcpXml(plan, probe, options)) {
    throw new Error("The published timeline no longer matches the saved job.");
  }
  const original = job.edit_media.kind === "original";
  if (original) await verifyJobSource(workspace, job.source);
  await verifyJobEditMedia(workspace, job.source, job.edit_media, { sourceVerified: original });

  // Keep the published bundle portable and identical to the Resolve XML for dual exports.
  const path = join(workspace.jobPath, "final-cut-pro", "import.fcpxmld");
  await writeText(join(path, "Info.fcpxml"), createFcpXml(plan, probe, { ...options, libraryPath }));
  return { path, projectName };
}

export async function submitFinalCutImport({ root, project, jobId, libraryPath, retry = false }, launch = run) {
  if (!project || slugify(project) !== project || !jobId) throw new Error("Expected a project slug and job ID.");
  const workspace = jobWorkspace(root, project, jobId);
  const job = await readJob(workspace);
  const receipt = join(workspace.jobPath, "final-cut-import.json");
  const lock = join(workspace.jobPath, ".final-cut-import.lock");
  try {
    await mkdir(lock);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error("A Final Cut Pro import is already in progress for this job.");
  }
  try {
    if (!retry && await fileExists(receipt)) {
      const previous = await readJson(receipt);
      if (previous.job_id !== jobId || previous.status !== "submitted") throw new Error("Unexpected Final Cut Pro submission record.");
      return { ...previous, status: "already_submitted" };
    }
    const { path, projectName } = await prepareImport(workspace, job, libraryPath);
    await launch("/usr/bin/open", ["-a", "Final Cut Pro", path], {
      env: { HOME: homedir(), PATH: "/usr/bin:/bin" },
    });
    // Launch Services acknowledges the request before Final Cut finishes importing it.
    const result = { status: "submitted", job_id: jobId, projectName, libraryPath, submitted_at: new Date().toISOString() };
    await writeJson(receipt, result);
    return result;
  } finally {
    await rmdir(lock);
  }
}

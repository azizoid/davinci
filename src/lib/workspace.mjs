import { randomUUID } from "node:crypto";
import { copyFile, link, readFile, readdir, rm } from "node:fs/promises";
import { basename, extname, join } from "node:path";

import { ensureDir, isoTimestamp, sha256, writeJson } from "./runtime.mjs";

export function jobWorkspace(root, projectSlug, jobId = `${projectSlug}-${isoTimestamp()}-${randomUUID()}`) {
  if (!/^[\p{Letter}\p{Number}_-]+$/u.test(jobId)) throw new Error("Invalid job ID.");
  const projectPath = join(root, "projects", projectSlug);
  const jobPath = join(projectPath, ".work", jobId);
  const editPath = `edits/${jobId}`;
  return {
    projectSlug, jobId, projectPath, jobPath, editPath,
    analysisPath: join(jobPath, "analysis"),
    planPath: join(jobPath, "plan"),
    resolvePath: join(jobPath, "resolve"),
    outputPath: join(projectPath, editPath),
    manifestPath: join(jobPath, "job.json"),
  };
}

export async function storeSource(workspace, source) {
  const rawPath = join(workspace.projectPath, "raw");
  await ensureDir(rawPath);
  const temporaryPath = join(rawPath, `.${randomUUID()}.tmp`);
  try {
    await copyFile(source, temporaryPath);
    const hash = await sha256(temporaryPath);
    const name = basename(source);
    const extension = extname(name);
    for (const candidate of [name, `${basename(name, extension)}-${hash}${extension}`]) {
      const destination = join(rawPath, candidate);
      try {
        await link(temporaryPath, destination);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        if (await sha256(destination) !== hash) continue;
      }
      return { original_path: source, path: `raw/${candidate}`, sha256: hash };
    }
    throw new Error("Could not store a source copy without replacing existing media.");
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

export async function readJob(workspace) {
  const job = JSON.parse(await readFile(workspace.manifestPath, "utf8"));
  if (job.schema_version !== "1.0" || job.job_id !== workspace.jobId || job.project_id !== workspace.projectSlug) {
    throw new Error(`Job manifest does not match ${workspace.jobId} or uses an unsupported version.`);
  }
  return job;
}

export async function verifyJobSource(workspace, source) {
  const missing = () => new Error(`Could not verify the original media for job ${workspace.jobId}. Restore its source copy in projects/${workspace.projectSlug}/raw/ and try again.`);
  if (!/^[a-f0-9]{64}$/u.test(source?.sha256)) throw missing();
  if (source.path && !/^raw\/[^/\\]+$/u.test(source.path)) throw missing();

  const files = await readdir(join(workspace.projectPath, "raw"), { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") throw missing();
    throw error;
  });
  const names = files.filter((file) => file.isFile() && !file.name.endsWith(".tmp")).map((file) => file.name).sort();
  const candidates = source.path ? names.filter((name) => `raw/${name}` === source.path) : names;
  for (const name of candidates) {
    const path = `raw/${name}`;
    if (await sha256(join(workspace.projectPath, path)) === source.sha256) return { ...source, path };
  }
  throw missing();
}

export function jobIdentifiers(workspace, source) {
  const projectPath = `/workspace/projects/${workspace.projectSlug}`;
  const outputPath = `${projectPath}/${workspace.editPath}`;
  return {
    jobId: workspace.jobId,
    projectPath: outputPath,
    sourcePath: `${projectPath}/${source.path}`,
    fcpxmlPath: `${outputPath}/resolve/timeline.fcpxml`,
    projectName: `AI Edit - ${workspace.jobId}`,
  };
}

export function publishJob(workspace, job) {
  return writeJson(join(workspace.projectPath, "project.json"), {
    schema_version: "1.0",
    project_id: workspace.projectSlug,
    latest_job_id: workspace.jobId,
    latest_edit_path: workspace.editPath,
    source: { path: job.source.path, sha256: job.source.sha256 },
    profile: job.profile,
    rights_attestation: "workspace-attested",
  });
}

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, link, lstat, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { basename, extname, join } from "node:path";

import { ensureDir, fileExists, isoTimestamp, sha256, writeJson } from "./runtime.mjs";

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
  if (job.delivery && (job.delivery.job_id !== job.job_id || (job.delivery.project_id ?? job.project_id) !== job.project_id)) {
    throw new Error("Saved delivery does not match its job manifest.");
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

export async function verifyJobEditMedia(workspace, source, editMedia, { sourceVerified = false } = {}) {
  const missing = () => new Error(`Could not verify the editing media for job ${workspace.jobId}. Restore the saved editing copy or use replan to create a new revision.`);
  if (editMedia?.source_sha256 !== source.sha256 || !/^[a-f0-9]{64}$/u.test(editMedia.sha256)) throw missing();
  if (editMedia.kind === "original") {
    if (editMedia.path !== source.path || editMedia.sha256 !== source.sha256) throw missing();
    if (sourceVerified) return editMedia;
  } else if (!["cfr", "selected_audio"].includes(editMedia.kind) || !/^media\/[\p{Letter}\p{Number}_-]+\/edit\.mov$/u.test(editMedia.path)) {
    throw missing();
  }
  const path = join(workspace.projectPath, editMedia.path);
  const file = await lstat(path).catch(() => null);
  if (!file?.isFile() || await sha256(path) !== editMedia.sha256) throw missing();
  return editMedia;
}

export function jobIdentifiers(workspace, editMedia) {
  const projectPath = `/workspace/projects/${workspace.projectSlug}`;
  const outputPath = `${projectPath}/${workspace.editPath}`;
  return {
    jobId: workspace.jobId,
    projectPath: outputPath,
    sourcePath: `${projectPath}/${editMedia.path}`,
    projectName: `AI Edit - ${workspace.jobId}`,
  };
}

// project.json is replaced on every publication. Lock a stable sibling instead.
// The editor's Python runtime acquires flock on a duplicate of our open file
// descriptor. The lock survives the helper's exit until Node closes its copy.
async function withPublicationLock(workspace, update) {
  const lock = await open(join(workspace.projectPath, ".publication.lock"), "a", 0o600);
  try {
    const helper = spawn("python3", ["-c", "import fcntl; fcntl.flock(3, fcntl.LOCK_EX)"], {
      stdio: ["ignore", "ignore", "inherit", lock.fd],
      timeout: 10000,
    });
    const [code, signal] = await once(helper, "close");
    if (code !== 0) throw new Error(`Could not lock project publication (${signal ?? code}). Retry with resume.`);
    return await update(join(workspace.projectPath, "project.json"));
  } finally {
    await lock.close();
  }
}

export function publishJob(workspace, job) {
  return withPublicationLock(workspace, (project) => writeJson(project, {
    schema_version: "1.0",
    project_id: workspace.projectSlug,
    latest_job_id: workspace.jobId,
    latest_edit_path: workspace.editPath,
    source: { path: job.source.path, sha256: job.source.sha256 },
    profile: job.profile,
    rights_attestation: "workspace-attested",
  }));
}

export function withdrawPublication(workspace) {
  return withPublicationLock(workspace, async (project) => {
    if (!(await fileExists(project))) return;
    const current = JSON.parse(await readFile(project, "utf8"));
    if (current.latest_job_id === workspace.jobId) {
      await rename(project, join(workspace.jobPath, "previous-project.json"));
    }
  });
}

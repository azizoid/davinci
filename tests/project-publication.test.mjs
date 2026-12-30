import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { jobWorkspace, publishJob, withdrawPublication } from "../src/lib/workspace.mjs";

const job = { source: { path: "raw/test.mov", sha256: "test" }, profile: "test" };

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), "project-publication-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const old = jobWorkspace(root, "demo", "old");
  const next = jobWorkspace(root, "demo", "next");
  await fs.mkdir(old.jobPath, { recursive: true });
  await fs.mkdir(next.jobPath, { recursive: true });
  return { old, next, pointer: join(old.projectPath, "project.json") };
}

// Probe from another process at the exact filesystem operations that raced.
// This catches a lock released between the ownership check and the rename.
test("publish and withdraw hold the same project lock through each pointer change", async (t) => {
  const { old, pointer } = await fixture(t);
  const seen = [];
  function probe(operation) {
    const result = spawnSync("python3", ["-c", `
import fcntl, sys
with open(sys.argv[1], "a") as lock:
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        sys.exit(42)
`, join(old.projectPath, ".publication.lock")]);
    assert.equal(result.status, 42, `${operation} was not locked: ${result.stderr}`);
    seen.push(operation);
  }
  const { readFile, rename } = fs;
  t.mock.method(fs, "readFile", async (path, ...args) => {
    const data = await readFile(path, ...args);
    if (path === pointer) probe("check owner");
    return data;
  });
  t.mock.method(fs, "rename", async (from, to) => {
    if (to === pointer) probe("publish");
    if (from === pointer) probe("withdraw");
    return rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  await publishJob(old, job);
  await withdrawPublication(old);
  assert.deepEqual(seen, ["publish", "check owner", "withdraw"]);
});

test("a concurrent publish survives withdrawal of an older job", async (t) => {
  const { old, next, pointer } = await fixture(t);
  await publishJob(old, job);
  await Promise.all([withdrawPublication(old), publishJob(next, job)]);
  assert.equal(JSON.parse(await fs.readFile(pointer)).latest_job_id, next.jobId);
  await withdrawPublication(old);
  assert.equal(JSON.parse(await fs.readFile(pointer)).latest_job_id, next.jobId);
});

test("failed pointer updates release the lock for another job", async (t) => {
  const { old, next, pointer } = await fixture(t);
  await fs.writeFile(pointer, "broken");
  await assert.rejects(withdrawPublication(old), SyntaxError);
  await publishJob(next, job);
  assert.equal(JSON.parse(await fs.readFile(pointer)).latest_job_id, next.jobId);
});

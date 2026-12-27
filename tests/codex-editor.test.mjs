import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { submitFinalCutImport } from "../host/final-cut.mjs";
import { editorialSettings } from "../src/lib/editorial-providers.mjs";
import { runEdit, runReplan, runResume } from "../src/lib/pipeline.mjs";
import { run, writeJson } from "../src/lib/runtime.mjs";
import { jobWorkspace, readJob } from "../src/lib/workspace.mjs";
import { verifiedJobOptions } from "./verified-job-fixture.mjs";

const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const words = [
  { type: "word", text: "Welcome…", start: 0.1, end: 0.5 },
  { type: "word", text: "Welcome!", start: 1.1, end: 1.7 },
];

function response(job_id) {
  return {
    job_id,
    keep_ranges: [{ start_ms: 900, end_ms: 2000, phrase_ids: ["phrase-000002"], reason: "Complete take", confidence: 1 }],
    remove_ranges: [{ start_ms: 0, end_ms: 900, phrase_ids: ["phrase-000001"], reason: "Abandoned welcome", confidence: 0.95 }],
    review_ranges: [], chapters: [], summary: "Keep the complete welcome.", warnings: [],
  };
}

async function clip(t) {
  const root = await mkdtemp(join(tmpdir(), "codex edit "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "welcome.mov");
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=size=160x90:rate=25",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "2", "-c:v", "libx264", "-c:a", "pcm_s16le", source]);
  return { root, source };
}

test("Codex uses the active session and rejects an API model override before transcription", () => {
  assert.deepEqual(editorialSettings("codex"), { provider: "codex", model: "active-session" });
  assert.throws(() => editorialSettings("codex", "gpt-example"), /--editor-model/u);
});

test("Codex editing still requires confirmation of recording rights", async (t) => {
  const saved = process.env;
  t.after(() => { process.env = saved; });
  process.env = { ...saved, WORKSPACE_RIGHTS_ATTESTED: "false" };
  await assert.rejects(runEdit("/unused", { editorProvider: "codex" }), /WORKSPACE_RIGHTS_ATTESTED=true/u);
});

test("Codex waits for a job-bound selection, validates retries, and delivers with a single transcription", verifiedJobOptions, async (t) => {
  const { root, source } = await clip(t);
  const saved = process.env;
  t.after(() => { process.env = saved; });
  process.env = {
    ...saved, EDITOR_PROVIDER: "codex", WORKSPACE_RIGHTS_ATTESTED: "true",
    ELEVENLABS_API_KEY: "test-scribe-key", TRANSCRIBER: "elevenlabs", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "",
  };
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    requests.push(url);
    assert.equal(url, "https://api.elevenlabs.io/v1/speech-to-text");
    return Response.json({ words });
  });
  const pending = await runEdit(root, { source, target: "both", resolveMode: "fcpxml", captions: true });
  const project = "welcome";
  const job = pending.job_id;
  const workspace = jobWorkspace(root, project, job);
  const resume = () => runResume(root, { project, job });
  assert.equal(pending.status, "awaiting_codex");
  assert.equal((await readJob(workspace)).state, "awaiting_codex");
  assert.equal(pending.request_path, join(workspace.analysisPath, "codex-request.md"));
  assert.equal(pending.response_path, join(workspace.planPath, "codex-response.json"));
  const request = await readFile(pending.request_path, "utf8");
  assert.ok(request.includes(job));
  assert.match(request, /phrase-000002.*Welcome!/u);
  assert.match(request, /"Welcome!"@1100-1700ms/u);
  assert.match(request, /keep_ranges/u);
  assert.doesNotMatch(request, /test-scribe-key/u);
  await assert.rejects(runReplan(root, { project, job, reuseEditorial: true }), /waiting for Codex/u);
  await rm(pending.request_path);
  assert.deepEqual(await resume(), pending);
  assert.equal(await readFile(pending.request_path, "utf8"), request);

  // Changing the current provider or adding credentials cannot switch a pending job.
  Object.assign(process.env, { EDITOR_PROVIDER: "openai", OPENAI_API_KEY: "unused", ANTHROPIC_API_KEY: "unused" });
  const valid = response(job);
  for (const [invalid, error] of [
    ["{", /JSON/u],
    [response("wrong-job"), /job_id/u],
    [{ ...valid, summary: "" }, /summary/u],
    [{ ...valid, keep_ranges: [{ ...valid.keep_ranges[0], confidence: 1.1 }] }, /confidence/u],
    [{ ...valid, keep_ranges: [{ ...valid.keep_ranges[0], phrase_ids: ["phrase-000001"] }] }, /phrase evidence/u],
    [{ ...valid, chapters: [{ start_ms: 2000, title: "Late" }] }, /chapter/u],
  ]) {
    await writeFile(pending.response_path, typeof invalid === "string" ? invalid : JSON.stringify(invalid));
    await assert.rejects(resume(), error);
    assert.equal((await readJob(workspace)).last_successful_state, "awaiting_codex");
    await assert.rejects(readFile(join(workspace.planPath, "editorial-plan.json")), { code: "ENOENT" });
    await assert.rejects(readFile(join(workspace.projectPath, "project.json")), { code: "ENOENT" });
  }
  await writeJson(pending.response_path, {
    ...valid, provider: "openai", model: "invented", phrases: [],
    remove_ranges: [{ ...valid.remove_ranges[0], removable_word_ids: [] }],
  });
  const transcriptPath = join(workspace.analysisPath, "transcript.raw.json");
  const original = await readFile(transcriptPath);
  await writeJson(transcriptPath, { words: [] });
  await assert.rejects(resume(), /manifest or WAV/u);
  await writeFile(transcriptPath, original);
  const result = await resume();
  assert.equal(result.status, "handoff_ready");
  assert.ok(result.fcpxml_path && result.final_cut_pro_path);
  const plan = JSON.parse(await readFile(join(workspace.planPath, "editorial-plan.json"), "utf8"));
  assert.equal(plan.provider, "codex");
  assert.equal(plan.model, "active-session");
  assert.equal(plan.phrases[1].text, "Welcome!");
  assert.deepEqual(plan.keep_ranges, valid.keep_ranges);
  assert.deepEqual(plan.remove_ranges, valid.remove_ranges);
  const captions = await readFile(join(workspace.outputPath, "captions.srt"), "utf8");
  assert.match(captions, /Welcome!/u);
  assert.doesNotMatch(captions, /Welcome…/u);
  await writeFile(pending.response_path, "invalid after approval");
  assert.deepEqual(await resume(), result);
  const reuse = await runReplan(root, { project, job, reuseEditorial: true });
  assert.equal(reuse.status, "handoff_ready");
  const revision = await runReplan(root, { project, job, editorProvider: "codex", resolve: "http://localhost:8788/?unused" });
  assert.equal(revision.status, "awaiting_codex");
  assert.notEqual(revision.job_id, job);
  const revisionJob = await readJob(jobWorkspace(root, project, revision.job_id));
  assert.equal(revisionJob.settings.resolve_bridge_origin, "http://localhost:8788");
  await writeJson(revision.response_path, response(revision.job_id));
  assert.equal((await runResume(root, { project, job: revision.job_id })).status, "handoff_ready");
  assert.deepEqual(requests, ["https://api.elevenlabs.io/v1/speech-to-text"]);
});

test("CLI prints usable Codex paths and a resume command, then accepts the answer in a separate process", verifiedJobOptions, async (t) => {
  const { root, source } = await clip(t);
  const mock = join(root, "mock.json");
  await writeJson(mock, { words });
  const invoke = async (...args) => (await run(process.execPath, [cli, ...args], {
    env: { ...process.env, PROJECT_ROOT: root, DAVINCHI_DATA_DIR: root, TRANSCRIBER: "mock",
      WORKSPACE_RIGHTS_ATTESTED: "true", EDITOR_PROVIDER: "openai", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "" },
  })).stdout;
  const output = await invoke("edit", "--editor-provider", "codex", "--source", source, "--mock-transcript", mock, "--target", "final-cut-pro");
  const [job] = await readdir(join(root, "projects", "welcome", ".work"));
  const workspace = jobWorkspace(root, "welcome", job);
  assert.ok(output.includes(join(workspace.analysisPath, "codex-request.md")));
  const responsePath = join(workspace.planPath, "codex-response.json");
  assert.ok(output.includes(responsePath));
  assert.ok(output.includes(`resume --project welcome --job ${job}`));
  assert.doesNotMatch(output, /delivery status|import-final-cut/u);
  await writeJson(responsePath, response(job));
  const done = await invoke("resume", "--project", "welcome", "--job", job);
  assert.match(done, /handoff ready/u);
  assert.match(done, /timeline.fcpxmld/u);
  assert.ok(done.includes(`node host/import-final-cut.mjs --project welcome --job ${job}`));
  const submitted = await submitFinalCutImport({
    root, project: "welcome", jobId: job, libraryPath: join(root, "AI Edits.fcpbundle"),
  }, async (_command, args) => {
    const xml = await readFile(join(args[2], "Info.fcpxml"), "utf8");
    assert.ok(xml.includes(`<project name="AI Edit - ${job}">`));
  });
  assert.equal(submitted.status, "submitted");
  const dryRun = await invoke("edit", "--dry-run", "--source", source, "--target", "final-cut-pro");
  assert.doesNotMatch(dryRun, /import-final-cut/u);
});

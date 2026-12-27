import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createEditorialPlan } from "../src/lib/editor.mjs";
import { runEdit, runReplan, runResume } from "../src/lib/pipeline.mjs";
import { buildObservations } from "../src/lib/plan.mjs";
import { executeResolve } from "../src/lib/resolve-client.mjs";
import { run } from "../src/lib/runtime.mjs";
import { transcribeAudio } from "../src/lib/transcribe.mjs";
import { verifiedJobOptions } from "./verified-job-fixture.mjs";

const transcript = { words: [{ id: "word-1", text: "Hello", start_s: 0.1, end_s: 0.4 }] };
const probe = { format: { duration_s: 1 }, video: { fps: 25, fps_expression: "25/1" }, audio: { sample_rate: 48000 } };
const plan = () => createEditorialPlan(transcript, buildObservations(transcript, probe), probe);
const fixture = fileURLToPath(new URL("fixtures/mock-transcript.json", import.meta.url));
const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));

function selection() {
  return {
    keep_ranges: [{ start_ms: 0, end_ms: 1000, reason: "Keep greeting.", confidence: 1, phrase_ids: ["phrase-000001"] }],
    remove_ranges: [], review_ranges: [], chapters: [], summary: "Greeting", warnings: [],
  };
}

function claudeResponse(output = selection(), stop_reason = "end_turn") {
  return Response.json({
    stop_reason,
    content: [{ type: "thinking", thinking: "ignored" }, { type: "text", text: JSON.stringify(output) }],
  });
}

function configureProviders(t) {
  const saved = process.env;
  process.env = {
    ...saved, OPENAI_API_KEY: "offline-editor-test", ELEVENLABS_API_KEY: "offline-speech-test",
    ANTHROPIC_API_KEY: "offline-claude-test", ANTHROPIC_MODEL: "", EDITOR_MODEL: "gpt-6.3-astra",
    WORKSPACE_RIGHTS_ATTESTED: "true", EDITOR_PROVIDER: "openai", TRANSCRIBER: "elevenlabs",
    PROVIDER_TIMEOUT_MS: "5000",
  };
  t.after(() => { process.env = saved; });
}

test("sends and records the same model with structured output and storage disabled", async (t) => {
  configureProviders(t);
  delete process.env.EDITOR_MODEL;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, request) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    const body = JSON.parse(request.body);
    assert.equal(body.store, false);
    assert.equal(body.text.format.strict, true);
    assert.equal(body.text.format.schema.properties.keep_ranges.items.properties.confidence.maximum, 1);
    assert.equal(request.headers.Authorization, "Bearer offline-editor-test");
    requests.push(body.model);
    return Response.json({ output_text: JSON.stringify(selection()) });
  });
  assert.equal((await plan()).model, "gpt-6.3-astra");
  process.env.EDITOR_MODEL = "custom-model";
  assert.equal((await plan()).model, "custom-model");
  assert.deepEqual(requests, ["gpt-6.3-astra", "custom-model"]);
});

test("Claude gets the grounded prompt and its own schema, model and credentials", async (t) => {
  configureProviders(t);
  process.env.EDITOR_PROVIDER = "anthropic";
  delete process.env.OPENAI_API_KEY;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, request) => {
    assert.equal(url, "https://api.anthropic.com/v1/messages");
    assert.equal(request.method, "POST");
    assert.equal(request.headers.Authorization, "Bearer offline-claude-test");
    assert.equal(request.headers["anthropic-version"], "2026-10-21");
    const body = JSON.parse(request.body);
    assert.ok(body.max_tokens > 0);
    assert.match(body.system[0].text, /editorial planner/u);
    assert.equal(body.messages[0].role, "user");
    assert.match(body.messages[0].content, /phrase-000001.*Hello/u);
    assert.equal(body.output_config.format.type, "json_schema");
    const { schema } = body.output_config.format;
    assert.equal(schema.additionalProperties, false);
    assert.equal(schema.properties.keep_ranges.items.additionalProperties, false);
    assert.doesNotMatch(JSON.stringify(schema), /"minimum"|"maximum"|"minLength"/u);
    requests.push(body.model);
    return claudeResponse({ ...selection(), provider: "heuristic", model: "invented", phrases: [] });
  });
  const first = await plan();
  assert.equal(first.provider, "anthropic");
  assert.equal(first.model, "claude-sonnet-5-5");
  assert.equal(first.phrases[0].text, "Hello");
  process.env.ANTHROPIC_MODEL = "claude-opus-5-5";
  assert.equal((await plan()).model, "claude-opus-5-5");
  assert.deepEqual(requests, ["claude-sonnet-5-5", "claude-opus-5-5"]);
});

test("incomplete or invalid Claude responses fail locally with no fallback to OpenAI", async (t) => {
  configureProviders(t);
  process.env.EDITOR_PROVIDER = "anthropic";
  const invalidRange = (changes) => ({ ...selection(), keep_ranges: [{ ...selection().keep_ranges[0], ...changes }] });
  const failures = [
    [new Response("bad json"), /invalid JSON/u],
    [Response.json({}), /incomplete/u],
    [claudeResponse(selection(), "max_tokens"), /token limit/u],
    [claudeResponse(selection(), "refusal"), /declined/u],
    [Response.json({ stop_reason: "end_turn", content: [] }), /valid editorial plan/u],
    [claudeResponse({}), /keep_ranges/u],
    [claudeResponse({ ...selection(), summary: " " }), /summary/u],
    [claudeResponse(invalidRange({ confidence: 1.1 })), /confidence/u],
    [claudeResponse(invalidRange({ reason: "" })), /reason/u],
    [claudeResponse(invalidRange({ phrase_ids: ["invented"] })), /phrase evidence/u],
    [new Response("offline-claude-test offline-editor-test offline-speech-test", { status: 401 }),
      /Anthropic returned 401: \[redacted\] \[redacted\] \[redacted\]/u],
  ];
  let response;
  const network = t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url, "https://api.anthropic.com/v1/messages");
    return response;
  });
  for (const [result, message] of failures) {
    response = result;
    await assert.rejects(plan(), message);
  }
  assert.equal(network.mock.callCount(), failures.length);
});

test("CLI checks the chosen provider and model before transcription and rejects overrides on resume", async (t) => {
  configureProviders(t);
  const root = await mkdtemp(join(tmpdir(), "davinchi-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const edit = ["edit", "--source", fixture, "--editor-provider", "anthropic"];
  const invoke = (args, env = {}) => run(process.execPath, [cli, ...args], {
    env: { ...process.env, PROJECT_ROOT: root, DAVINCHI_DATA_DIR: root, ...env },
  });
  await assert.rejects(invoke(["edit", "--source", fixture], { EDITOR_PROVIDER: "openai", OPENAI_API_KEY: "" }),
    /OPENAI_API_KEY is required.*--editor-provider codex/u);
  await assert.rejects(invoke(edit, { ANTHROPIC_API_KEY: "" }), /ANTHROPIC_API_KEY is required/u);
  await assert.rejects(invoke([...edit, "--editor-model", "gpt-6.3-astra"]), /anthropic model/u);
  await assert.rejects(invoke(["edit", "--source", fixture, "--editor-provider", "unknown"]), /Unsupported editorial provider/u);
  await assert.rejects(invoke(["resume", "--editor-provider", "anthropic"]), /Use replan/u);
  await assert.rejects(invoke(["resume", "--editor-model", "claude-sonnet-5-5"]), /Use replan/u);
  assert.deepEqual(await readdir(root), []);
});

test("provider deadlines cover both the initial request and reading the response", async (t) => {
  configureProviders(t);
  t.mock.method(globalThis, "fetch", async (url, { signal }) => {
    assert.ok(signal instanceof AbortSignal);
    const blocked = () => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    return url.includes("elevenlabs") ? blocked() : { ok: true, text: blocked };
  });
  process.env.PROVIDER_TIMEOUT_MS = "0";
  await assert.rejects(plan(), /PROVIDER_TIMEOUT_MS/u);
  process.env.PROVIDER_TIMEOUT_MS = "20";
  // AbortSignal.timeout is unref'ed, so keep the test process alive until both deadlines fire.
  const timer = setTimeout(() => {}, 2000);
  t.after(() => clearTimeout(timer));
  await Promise.all([
    assert.rejects(plan(), /Editorial model timed out after 20 ms/u),
    assert.rejects(transcribeAudio(fixture), /ElevenLabs Scribe timed out after 20 ms/u),
  ]);
});

test("dry-run flags on other commands fail before any provider or bridge access", async () => {
  for (const command of [runReplan, runResume]) {
    await assert.rejects(command("/unused", { dryRun: true }), /only available for edit/u);
  }
});

test("a key alone does not opt a project into hosted processing", async (t) => {
  configureProviders(t);
  delete process.env.TRANSCRIBER;
  delete process.env.EDITOR_PROVIDER;
  const network = t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected network access"));
  await assert.rejects(plan(), /EDITOR_PROVIDER=openai/u);
  await assert.rejects(transcribeAudio(fixture), /TRANSCRIBER=elevenlabs/u);
  assert.equal(network.mock.callCount(), 0);
});

test("the Resolve client rejects remote destinations before reading its token", async () => {
  await assert.rejects(executeResolve({}, "http://remote.invalid:8787", "/unused"), /local address/u);
  await assert.rejects(executeResolve({}, "http://localhost@remote.invalid", "/unused"), /local address/u);
});

test("a dry run stays offline with credentials, bridge mode and rendering enabled", verifiedJobOptions, async (t) => {
  configureProviders(t);
  const root = await mkdtemp(join(tmpdir(), "davinchi-offline-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "fixture.mov");
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=size=160x90:rate=25",
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "5", "-c:v", "libx264", "-c:a", "pcm_s16le", source]);
  const network = t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected network access"));
  for (const mockTranscript of [undefined, fixture]) {
    const project = mockTranscript ? "words" : "empty";
    const result = await runEdit(root, {
      source, project, dryRun: true, mockTranscript, transcriber: "elevenlabs", resolveMode: "bridge",
      renderFinal: true, target: "both", editorProvider: "anthropic", editorModel: "claude-opus-5-5",
    });
    assert.equal(result.status, "dry_run");
    assert.equal(result.render_path, undefined);
    const projectPath = join(root, "projects", project);
    const job = join(projectPath, ".work", result.job_id);
    const normalized = JSON.parse(await readFile(join(job, "analysis", "transcript.normalized.json"), "utf8"));
    assert.equal(normalized.provider, "mock");
    assert.equal(normalized.words.length, mockTranscript ? 7 : 0);
    const editorial = JSON.parse(await readFile(join(job, "plan", "editorial-plan.json"), "utf8"));
    assert.equal(editorial.provider, "heuristic");
    assert.ok(!(await readdir(projectPath)).includes("project.json"));
    await assert.rejects(runReplan(root, { project, job: result.job_id }), /fresh edit/u);
    process.env.EDITOR_PROVIDER = "heuristic";
    await assert.rejects(runReplan(root, { project, job: result.job_id, editorProvider: "anthropic" }), /fresh edit/u);
    process.env.EDITOR_PROVIDER = "openai";
  }
  assert.equal(network.mock.callCount(), 0);
});

test("switching planners on a real clip reuses transcription and exports both timelines", verifiedJobOptions, async (t) => {
  configureProviders(t);
  const root = await mkdtemp(join(tmpdir(), "davinchi-provider-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = "switch";
  const source = join(root, "fixture.mov");
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=size=160x90:rate=25",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "1", "-c:v", "libx264", "-c:a", "pcm_s16le", source]);
  const hosts = [];
  t.mock.method(globalThis, "fetch", async (url, request) => {
    const host = new URL(url).hostname;
    hosts.push(host);
    if (host === "api.elevenlabs.io") {
      assert.ok(request.body.get("file").size > 0);
      return Response.json({ words: [{ type: "word", text: "Hello", start: 0.1, end: 0.4 }] });
    }
    const { model } = JSON.parse(request.body);
    if (host === "api.anthropic.com") {
      assert.equal(model, "claude-opus-5-5");
      return claudeResponse();
    }
    assert.equal(host, "api.openai.com");
    assert.equal(model, "gpt-6.3-astra");
    return Response.json({ output: [{ content: [{ type: "output_text", text: JSON.stringify(selection()) }] }] });
  });

  const first = await runEdit(root, {
    source, project, target: "both", resolveMode: "fcpxml", editorProvider: "anthropic", editorModel: "claude-opus-5-5",
  });
  process.env.EDITOR_PROVIDER = "anthropic";
  const second = await runReplan(root, { project, job: first.job_id, editorProvider: "openai" });
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.OPENAI_API_KEY;
  for (const [result, provider, model] of [[first, "anthropic", "claude-opus-5-5"], [second, "openai", "gpt-6.3-astra"]]) {
    assert.equal(result.status, "handoff_ready");
    assert.ok(result.fcpxml_path && result.final_cut_pro_path);
    const work = join(root, "projects", project, ".work", result.job_id);
    const job = JSON.parse(await readFile(join(work, "job.json"), "utf8"));
    assert.deepEqual(job.settings.editor, { provider, model });
    const decisions = JSON.parse(await readFile(join(work, "plan", "edit-decision-list.json"), "utf8"));
    assert.equal(decisions.editorial.provider, provider);
    assert.equal(decisions.editorial.model, model);
    assert.equal((await runResume(root, { project, job: result.job_id })).job_id, result.job_id);
  }
  assert.deepEqual(hosts, ["api.elevenlabs.io", "api.anthropic.com", "api.openai.com"]);
});

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import * as editor from "../src/lib/editor.mjs";
import { runResume } from "../src/lib/pipeline.mjs";
import { buildEditPlan, buildObservations } from "../src/lib/plan.mjs";
import { writeJson } from "../src/lib/runtime.mjs";
import { makeVerifiedJob, verifiedJobOptions } from "./verified-job-fixture.mjs";

const transcript = {
  words: [
    { id: "word-1", text: "First.", start_s: 0.1, end_s: 0.4 },
    { id: "word-2", text: "Second.", start_s: 1, end_s: 2 },
  ],
};
const probe = {
  format: { duration_s: 3 },
  video: { fps: 25, fps_expression: "25/1" },
  audio: { sample_rate: 48000 },
};
const observations = buildObservations(transcript, probe);
const { phrases } = editor.buildEditorialView(transcript, observations);
const [first, second] = phrases.map(({ id }) => id);

const range = (start_ms, end_ms, phrase_ids) => ({ start_ms, end_ms, phrase_ids, reason: "Test selection", confidence: 1 });
const editorial = (keep_ranges, remove_ranges = []) => ({ keep_ranges, remove_ranges, review_ranges: [], chapters: [] });

test("rejects a fabricated phrase in the planner response before compiling a cut", async (t) => {
  const priorKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "local-testing-only";
  t.after(() => {
    if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = priorKey;
  });
  const result = { ...editorial([range(1500, 1900, ["fabricated-phrase"])]), summary: "Selection", warnings: [] };
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ output_text: JSON.stringify(result) })));
  await assert.rejects(editor.createEditorialPlan(transcript, observations, probe, "openai"), /keep_ranges.*1500.*1900.*fabricated-phrase/u);
});

test("rejects unrelated, missing and incomplete evidence for spoken ranges", () => {
  assert.throws(() => editor.validateRanges(editorial([range(1500, 1900, [first])]), 3000, phrases), /keep_ranges.*1500.*1900.*phrase-000001/u);
  assert.throws(() => editor.validateRanges(editorial([range(1500, 1900, [])]), 3000, phrases), /keep_ranges.*1500.*1900.*\[\]/u);
  assert.throws(() => editor.validateRanges(editorial([range(100, 2000, [first])]), 3000, phrases), /phrase-000002/u);
});

test("rejects unordered ranges while retaining bounds and chapter validation", () => {
  assert.throws(() => editor.validateRanges(editorial([range(1000, 2000, [second]), range(100, 400, [first])]), 3000, phrases), /order/u);
  assert.throws(() => editor.validateRanges(editorial([range(0, 3001, [first, second])]), 3000, phrases), /invalid keep_ranges/u);
  const withChapters = { ...editorial([range(0, 3000, [first, second])]), chapters: [{ start_ms: 1000, title: "Second" }, { start_ms: 100, title: "First" }] };
  assert.throws(() => editor.validateRanges(withChapters, 3000, phrases), /chapters out of order/u);
});

test("accepts multi-phrase selection and its bounded pause cuts", () => {
  const plan = editorial([range(0, 3000, [first, second])], [
    range(0, 50, [first]),
    range(500, 900, [first, second]),
    range(2100, 2200, [second]),
  ]);
  assert.deepEqual(editor.validateRanges(plan, 3000, phrases), plan);
});

test("retains a genuinely wordless source with the heuristic provider", async () => {
  const silentTranscript = { words: [] };
  const plan = await editor.createEditorialPlan(silentTranscript, buildObservations(silentTranscript, probe), probe, "heuristic");
  assert.deepEqual(plan.keep_ranges.map(({ start_ms, end_ms, phrase_ids }) => [start_ms, end_ms, phrase_ids]), [[0, 3000, []]]);
});

test("rebuilds authoritative phrase evidence before resuming an unfinished job", verifiedJobOptions, async (t) => {
  const { root, workspace } = await makeVerifiedJob(t, {
    project: "dialogue", words: transcript.words, rate: "25", frames: 75, duration: 3,
  });
  const normalizedPath = join(workspace.analysisPath, "transcript.normalized.json");
  const cachedTranscript = await readFile(normalizedPath, "utf8");
  await writeJson(join(workspace.planPath, "editorial-plan.json"), {
    ...editorial([range(1500, 1900, ["fabricated-phrase"])]),
    phrases: [{ ...phrases[1], id: "fabricated-phrase" }],
  });

  await assert.rejects(runResume(root, { project: workspace.projectSlug, job: workspace.jobId }), /fabricated-phrase.*replan/isu);
  await assert.rejects(readFile(join(workspace.planPath, "edit-plan.json")), { code: "ENOENT" });
  await assert.rejects(readFile(join(workspace.projectPath, "project.json")), { code: "ENOENT" });
  assert.equal(await readFile(normalizedPath, "utf8"), cachedTranscript);
});

test("keeps a word intersected by both keep boundaries with two frames of room on each side", () => {
  const plan = editor.validateRanges(editorial([range(1500, 1900, [second])]), 3000, phrases);
  const compiled = buildEditPlan(transcript, observations, probe, { jobId: "test-job" }, plan);
  assert.deepEqual(compiled.keptWords, [transcript.words[1]]);
  assert.deepEqual(compiled.editPlan.segments.map((s) => [s.source_start_frame, s.source_end_frame]), [[23, 52]]);
});

test("planners can protect a grounded beat without requesting meaning review", () => {
  const selection = {
    ...editorial([range(0, 3000, [first, second])]), summary: "Pause", warnings: [],
    protected_ranges: [range(400, 1000, [first, second])],
  };
  const finalize = () => editor.finalizeEditorialPlan(selection, { provider: "codex" }, 3000, phrases);
  assert.deepEqual(finalize().protected_ranges, selection.protected_ranges);
  selection.protected_ranges[0].phrase_ids = [first];
  assert.throws(finalize, /protected_ranges.*phrase-000002/);
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runEdit } from "../src/lib/pipeline.mjs";
import { run, writeJson } from "../src/lib/runtime.mjs";
import { jobWorkspace } from "../src/lib/workspace.mjs";

const hasMediaTools = ["ffmpeg", "ffprobe"].every((tool) => spawnSync(tool, ["-version"]).status === 0);
export const verifiedJobOptions = { skip: hasMediaTools ? false : "requires FFmpeg and ffprobe", timeout: 60_000 };

export async function makeVerifiedJob(t, { project, words, rate, frames, duration, captions, size = "160x90" }) {
  const root = await mkdtemp(join(tmpdir(), "davinchi-verified-job-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, "fixture.mov");
  await run("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", `color=size=${size}:rate=${rate}`,
    "-f", "lavfi", "-i", "anullsrc=channel_layout=mono:sample_rate=48000",
    "-t", String(duration), "-frames:v", String(frames),
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", input,
  ]);

  const mockTranscript = join(root, "transcript.json");
  await writeJson(mockTranscript, {
    words: words.map(({ text, start_s, end_s }) => ({ text, start: start_s, end: end_s, type: "word" })),
  });

  // Stop after real media and analysis have been pinned, before editorial or delivery artifacts are written.
  const interrupted = "test interrupted after verified analysis";
  const environment = { WORKSPACE_RIGHTS_ATTESTED: "true", OPENAI_API_KEY: "local-testing-only", EDITOR_PROVIDER: "openai" };
  const saved = new Map(Object.keys(environment).map((key) => [key, process.env[key]]));
  Object.assign(process.env, environment);
  const model = t.mock.method(globalThis, "fetch", async () => { throw new Error(interrupted); });
  try {
    await assert.rejects(runEdit(root, {
      project, source: input, transcriber: "mock", mockTranscript, resolveMode: "fcpxml", target: "both",
      ...(captions === undefined ? {} : { captions }),
    }), { message: interrupted });
  } finally {
    model.mock.restore();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  const [job] = await readdir(join(root, "projects", project, ".work"));
  return { root, workspace: jobWorkspace(root, project, job) };
}

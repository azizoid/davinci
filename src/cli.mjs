import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadDotEnv, redactProviderSecrets, slugify } from "./lib/runtime.mjs";
import { runEdit, runReplan, runResume } from "./lib/pipeline.mjs";

const PROJECT_ROOT = process.env.PROJECT_ROOT || resolve(fileURLToPath(new URL("..", import.meta.url)));

async function main() {
  await loadDotEnv(join(PROJECT_ROOT, ".env"));
  const dataRoot = resolve(PROJECT_ROOT, process.env.DAVINCHI_DATA_DIR || process.env.HOST_PROJECT_ROOT || "Videos");
  const [command, ...args] = process.argv.slice(2);
  if (command === "help" || !command) return printHelp();
  const commands = { edit: runEdit, replan: runReplan, resume: runResume };
  if (!Object.hasOwn(commands, command)) throw new Error(`Unknown command '${command}'.`);
  const options = parseArgs(args);
  if (command !== "edit" && Object.hasOwn(options, "audioTrack")) {
    throw new Error("--audio-track is only available for edit. Run a fresh edit to change the saved track.");
  }
  if (options.reuseEditorial && command !== "replan") throw new Error("--reuse-editorial requires replan.");
  if (command === "resume" && (options.pacing || options.resolveMode)) throw new Error("Resume uses saved pacing and Resolve mode. Use replan to change them.");
  if (command === "resume" && options.captions) throw new Error("Resume uses saved caption settings. Use replan --captions to request subtitles.");
  const result = await commands[command](dataRoot, options, PROJECT_ROOT);
  if (result.status === "awaiting_codex") {
    const runner = dataRoot === "/video-data" ? "docker compose run --rm editor" : "node src/cli.mjs";
    console.log(`[${result.job_id}] awaiting_codex — continue in this Codex session. No timeline has been delivered yet.`);
    console.log(`Read the complete request on the host: ${result.request_path}`);
    console.log(`Write the editorial selection as JSON on the host: ${result.response_path}`);
    console.log(`Then run: ${runner} resume --project ${result.project_id} --job ${result.job_id}`);
    return;
  }
  console.log(`[${result.job_id}] delivery status: ${result.status.replaceAll("_", " ")}`);
  if (result.draft_path) console.log(`[${result.job_id}] Private review draft: ${result.draft_path}`);
  if (result.drt_path) console.log(`[${result.job_id}] Resolve DRT: ${result.drt_path}`);
  if (result.fcpxml_path) console.log(`[${result.job_id}] Resolve timeline handoff: ${result.fcpxml_path}`);
  if (result.final_cut_pro_path) {
    console.log(`[${result.job_id}] Final Cut Pro timeline: ${result.final_cut_pro_path}`);
    if (result.status !== "dry_run") {
      const project = slugify(result.project_id ?? options.project);
      const action = result.fcpxml_path ? "Optional Mac import" : "Codex on Mac, run after delivery";
      console.log(`[${result.job_id}] ${action}: node host/import-final-cut.mjs --project ${project} --job ${result.job_id}`);
    }
  }
  if (result.project_export_path) console.log(`[${result.job_id}] Resolve project export: ${result.project_export_path}`);
  if (result.render_path) console.log(`[${result.job_id}] rendered: ${result.render_path}`);
  if (result.render_review?.repairs?.length) {
    console.log(`[${result.job_id}] Applied ${result.render_review.repairs.join(", ")}. See .work/${result.job_id}/validation/repair-history.json.`);
  }
  for (const warning of result.warnings || []) console.warn(warning);
  if (result.status === "dry_run") console.log(`[${result.job_id}] dry run complete`);
}

function parseArgs(args) {
  const options = {};
  const valueOptions = {
    "--source": "source", "--project": "project", "--transcriber": "transcriber",
    "--editor-provider": "editorProvider", "--editor-model": "editorModel",
    "--mock-transcript": "mockTranscript", "--music": "music", "--keyterms": "keyterms",
    "--pacing": "pacing", "--resolve": "resolve", "--resolve-mode": "resolveMode", "--job": "job",
  };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--dry-run") options.dryRun = true;
    else if (argument === "--reuse-editorial") options.reuseEditorial = true;
    else if (argument === "--captions") options.captions = true;
    else if (argument === "--render-final") options.renderFinal = true;
    else if (argument === "--target") {
      if (!args[index + 1] || args[index + 1].startsWith("--")) throw new Error("--target requires final-cut-pro, resolve, or both.");
      options.target = args[++index];
    } else if (argument === "--audio-track") {
      options.audioTrack = args[index + 1] && !args[index + 1].startsWith("--") ? args[++index] : null;
    } else if (Object.hasOwn(valueOptions, argument)) {
      if (!args[index + 1] || args[index + 1].startsWith("--")) throw new Error(`${argument} requires a value.`);
      options[valueOptions[argument]] = args[++index];
    } else throw new Error(`Unknown option '${argument}'.`);
  }
  return options;
}

function printHelp() {
  console.log(`Usage:
  node src/cli.mjs edit [--target <final-cut-pro|resolve|both>] [--source <file>] [--audio-track <zero-based audio ordinal>] [--keyterms "Codex,Claude"] [--music <file>] [--render-final] [--captions] [--dry-run] [--mock-transcript <file>]
  node src/cli.mjs replan --project <slug> --job <job-id> [--target <final-cut-pro|resolve|both>] [--captions]
  node src/cli.mjs resume --project <slug> --job <job-id>

Set EXPORT_TARGET in .env to choose the default for new edits (default: both). Pass --target to override it for one edit or revision.
For edit and replan, --pacing tight|natural controls quiet gaps. --resolve-mode drt|fcpxml|bridge selects the Resolve export.
Use replan --reuse-editorial to reapply a verified plan without provider calls.
For edit and replan, use --editor-provider <codex|openai|anthropic> or set EDITOR_PROVIDER in .env.
Codex writes a request for the active session. Write codex-response.json at the printed path and run the printed resume command.
Only API providers accept --editor-model <model-id>. Defaults come from EDITOR_MODEL (OpenAI) or ANTHROPIC_MODEL (Claude).
Use edit --dry-run for an offline test with no hosted calls, rendering, or Resolve bridge. Supply --mock-transcript for word timing or omit it to keep the whole recording.
Drop a recording into Videos and run edit. Data stays in Videos by default or in DAVINCHI_DATA_DIR if configured. --render-final creates an MP4 preview. --captions exports a separate SRT file. replan reuses cached transcription and inherits the saved target. resume uses the saved plan and delivery settings.`);
}

main().catch((error) => {
  console.error(`\nERROR: ${redactProviderSecrets(error.message)}`);
  process.exitCode = 1;
});

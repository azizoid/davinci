import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadDotEnv } from "./lib/runtime.mjs";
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
  if (command === "resume" && options.captions) throw new Error("Resume uses saved caption settings. Use replan --captions to request subtitles.");
  const result = await commands[command](dataRoot, options, PROJECT_ROOT);
  console.log(`[${result.job_id}] delivery status: ${result.status.replaceAll("_", " ")}`);
  if (result.fcpxml_path) console.log(`[${result.job_id}] Resolve timeline handoff: ${result.fcpxml_path}`);
  if (result.final_cut_pro_path) console.log(`[${result.job_id}] Final Cut Pro timeline: ${result.final_cut_pro_path}`);
  if (result.project_export_path) console.log(`[${result.job_id}] Resolve project export: ${result.project_export_path}`);
  if (result.render_path) console.log(`[${result.job_id}] rendered: ${result.render_path}`);
  for (const warning of result.warnings || []) console.warn(warning);
  if (result.status === "dry_run") console.log(`[${result.job_id}] dry run complete`);
}

function parseArgs(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--dry-run") options.dryRun = true;
    else if (argument === "--captions") options.captions = true;
    else if (argument === "--render-final") options.renderFinal = true;
    else if (argument === "--target") {
      if (!args[index + 1] || args[index + 1].startsWith("--")) throw new Error("--target requires final-cut-pro, resolve, or both.");
      options.target = args[++index];
    } else if (argument === "--audio-track") {
      options.audioTrack = args[index + 1] && !args[index + 1].startsWith("--") ? args[++index] : null;
    } else if (argument === "--source") options.source = args[++index];
    else if (argument === "--project") options.project = args[++index];
    else if (argument === "--transcriber") options.transcriber = args[++index];
    else if (argument === "--mock-transcript") options.mockTranscript = args[++index];
    else if (argument === "--music") options.music = args[++index];
    else if (argument === "--keyterms") options.keyterms = args[++index];
    else if (argument === "--resolve") options.resolve = args[++index];
    else if (argument === "--resolve-mode") options.resolveMode = args[++index];
    else if (argument === "--job") options.job = args[++index];
    else throw new Error(`Unknown option '${argument}'.`);
  }
  return options;
}

function printHelp() {
  console.log(`Usage:
  node src/cli.mjs edit [--target <final-cut-pro|resolve|both>] [--source <file>] [--audio-track <zero-based audio ordinal>] [--keyterms "Codex,Claude"] [--music <file>] [--render-final] [--captions] [--dry-run]
  node src/cli.mjs replan --project <slug> --job <job-id> [--target <final-cut-pro|resolve|both>] [--captions]
  node src/cli.mjs resume --project <slug> --job <job-id>

Set EXPORT_TARGET in .env to choose the default for new edits (default: both). Pass --target to override it for one edit or revision.
Drop a recording into Videos and run edit. Data stays in Videos by default or in DAVINCHI_DATA_DIR if configured. --render-final creates an MP4 preview. --captions exports a separate SRT file. replan reuses cached transcription and inherits the saved target. resume uses the saved plan and delivery settings.`);
}

main().catch((error) => {
  console.error(`\nERROR: ${error.message}`);
  process.exitCode = 1;
});

import { mkdir, readFile, writeFile, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fileExists, loadDotEnv, writeText } from "../src/lib/runtime.mjs";

const project = fileURLToPath(new URL("../", import.meta.url));
await loadDotEnv(join(project, ".env"));
const root = resolve(project, process.env.DAVINCHI_DATA_DIR || process.env.HOST_PROJECT_ROOT || "Videos");
const control = join(root, ".work");
const stop = join(control, "resolve-stop");
const directory = join(homedir(), "Library/Application Support/Blackmagic Design/DaVinci Resolve/Fusion/Scripts/Utility");
const path = join(directory, "Start AI Edit.lua");
if (process.platform !== "darwin") throw new Error("Run this installer on the Resolve Mac.");
await mkdir(control, { recursive: true, mode: 0o700 });
if (process.argv[2] === "--stop") {
  await writeFile(stop, "");
  console.log("The current watcher will stop. Run the installer again before restarting.");
} else {
  const marker = "-- Managed by davinchi-edit\n";
  if (await fileExists(path) && !(await readFile(path, "utf8")).startsWith(marker)) {
    throw new Error(`Another script already exists at ${path}`);
  }
  const load = (name) => readFile(new URL(name, import.meta.url), "utf8");
  const code = marker + `local root = ${JSON.stringify(root)}\n` + await load("finish.lua") + "\n" + await load("watch.lua");
  await mkdir(directory, { recursive: true });
  await writeText(path, code);
  if (await fileExists(stop)) await unlink(stop);
  console.log("In the destination Resolve project select Workspace > Scripts > Start AI Edit once.");
}

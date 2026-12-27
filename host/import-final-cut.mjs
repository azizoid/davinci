import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { loadDotEnv, redactProviderSecrets } from "../src/lib/runtime.mjs";
import { submitFinalCutImport } from "./final-cut.mjs";

async function main() {
  if (process.platform !== "darwin") throw new Error("Run the import on the Mac with Final Cut Pro, outside Docker.");
  const { values } = parseArgs({ options: {
    project: { type: "string" }, job: { type: "string" }, retry: { type: "boolean" },
  } });
  const checkout = fileURLToPath(new URL("../", import.meta.url));
  await loadDotEnv(join(checkout, ".env"));
  const result = await submitFinalCutImport({
    root: resolve(checkout, process.env.DAVINCHI_DATA_DIR || process.env.HOST_PROJECT_ROOT || "Videos"),
    project: values.project, jobId: values.job, retry: values.retry,
    libraryPath: process.env.FINAL_CUT_LIBRARY || join(homedir(), "Movies", "AI Edits.fcpbundle"),
  });
  const action = result.status === "submitted" ? "Submitted" : "Already submitted";
  console.log(`${action} to Final Cut Pro: ${result.projectName}\nLibrary: ${result.libraryPath}`);
  console.log("Check the project in Final Cut Pro to confirm the import.");
}

main().catch((error) => {
  console.error(`Final Cut Pro import error: ${redactProviderSecrets(error.message)}`);
  console.error("The original export is unchanged. Retry this import without rerunning the edit.");
  process.exitCode = 1;
});

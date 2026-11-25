import { readFile } from "node:fs/promises";
import { join } from "node:path";

export async function executeResolve(operationPlan, bridgeUrl) {
  let bridgeToken;
  try {
    bridgeToken = (await readFile(join(process.env.PROJECT_ROOT || process.cwd(), ".work", "resolve-bridge.token"), "utf8")).trim();
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error("Resolve bridge token is missing. Start host/resolve_bridge.py before running bridge mode.");
    }
    throw error;
  }
  if (!bridgeToken) throw new Error("Resolve bridge token is empty. Restart host/resolve_bridge.py.");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30 * 60 * 1000);
  try {
    const response = await fetch(`${bridgeUrl.replace(/\/$/u, "")}/execute`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${bridgeToken}`,
      },
      body: JSON.stringify(operationPlan),
      signal: controller.signal,
    });
    const body = await response.text();
    if (!response.ok) throw new Error(`Resolve bridge returned ${response.status}: ${body.slice(0, 1000)}`);
    return JSON.parse(body);
  } finally {
    clearTimeout(timeout);
  }
}

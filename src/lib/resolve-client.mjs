import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { displayDimensions } from "./probe.mjs";

export function createResolveRequest(plan, identifiers, renderFinal, probe) {
  const size = probe && displayDimensions(probe.video);
  return {
    schema_version: "1.1",
    plan_id: plan.plan_id,
    timeline_timebase: plan.timeline_timebase,
    target: {
      project_name: identifiers.projectName,
      timeline_name: `${identifiers.projectName}-timeline`,
      ...(size && size.height > size.width && { portrait_size: size }),
      source_path: identifiers.sourcePath,
      project_export_path: `${identifiers.projectPath}/resolve/${identifiers.projectName}.drp`,
      render_path: renderFinal ? `${identifiers.projectPath}/final.mp4` : null,
    },
    segments: plan.segments,
  };
}

export function resolveBridgeEndpoint(bridgeUrl) {
  const endpoint = new URL(bridgeUrl);
  if (!["http:", "https:"].includes(endpoint.protocol)
    || !["localhost", "127.0.0.1", "[::1]", "host.docker.internal"].includes(endpoint.hostname)
    || endpoint.username || endpoint.password) {
    throw new Error("The Resolve bridge must use a local address or host.docker.internal.");
  }
  endpoint.pathname = "/execute";
  endpoint.search = "";
  endpoint.hash = "";
  return endpoint;
}

export async function executeResolve(request, bridgeUrl, dataRoot) {
  const endpoint = resolveBridgeEndpoint(bridgeUrl);
  let bridgeToken;
  try {
    bridgeToken = (await readFile(join(dataRoot, ".work", "resolve-bridge.token"), "utf8")).trim();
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
    const response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${bridgeToken}`,
      },
      body: JSON.stringify(request),
      signal: controller.signal,
    });
    const body = await response.text();
    if (!response.ok) throw new Error(`Resolve bridge returned ${response.status}: ${body.slice(0, 1000)}`);
    return JSON.parse(body);
  } finally {
    clearTimeout(timeout);
  }
}

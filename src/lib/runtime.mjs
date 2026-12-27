import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function redactProviderSecrets(message) {
  for (const secret of [process.env.OPENAI_API_KEY, process.env.ANTHROPIC_API_KEY, process.env.ELEVENLABS_API_KEY]) {
    if (secret) message = message.replaceAll(secret, "[redacted]");
  }
  return message;
}

export async function requestProvider(provider, url, options) {
  const timeoutMs = Number(process.env.PROVIDER_TIMEOUT_MS || 900_000);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new Error("PROVIDER_TIMEOUT_MS must be a positive integer up to 2147483647.");
  }
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal });
    const body = await response.text();
    if (!response.ok) {
      const detail = redactProviderSecrets(body);
      throw new Error(`${provider} returned ${response.status}: ${detail.slice(0, 600)}`);
    }
    return body;
  } catch (error) {
    if (!signal.aborted) throw error;
    throw new Error(`${provider} timed out after ${timeoutMs} ms. Check the connection or increase PROVIDER_TIMEOUT_MS.`, { cause: error });
  }
}

export async function loadDotEnv(filePath) {
  let contents;
  try {
    contents = await readFile(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }

  for (const line of contents.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const separator = trimmed.indexOf("=");
    if (separator < 1) continue;
    const key = trimmed.slice(0, separator).trim();
    let value = trimmed.slice(separator + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

export async function ensureDir(directory) {
  await mkdir(directory, { recursive: true });
}

export async function writeText(filePath, value) {
  await ensureDir(dirname(filePath));
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, value, "utf8");
    await rename(temporaryPath, filePath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

export async function writeJson(filePath, value) {
  return writeText(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export async function run(command, args, options = {}) {
  try {
    return await execFileAsync(command, args, {
      maxBuffer: 20 * 1024 * 1024,
      ...options,
    });
  } catch (error) {
    const stderr = error.stderr ? `\n${String(error.stderr).trim()}` : "";
    throw new Error(`Command failed: ${command} ${args.join(" ")}${stderr}`, {
      cause: error,
    });
  }
}

export async function sha256(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

export async function fileExists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export async function listFiles(directory, extensions) {
  const entries = await readdir(directory, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => extensions.has(name.slice(name.lastIndexOf(".")).toLowerCase()))
    .sort()
    .map((name) => `${directory}/${name}`);
}

export function parseRational(value) {
  if (typeof value === "number") return value;
  const [numerator, denominator] = String(value).split("/").map(Number);
  if (!Number.isFinite(numerator)) return 0;
  return Number.isFinite(denominator) && denominator !== 0
    ? numerator / denominator
    : numerator;
}

export function slugify(value) {
  const slug = value
    .normalize("NFKD")
    .replaceAll(/[^\p{Letter}\p{Number}]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "")
    .toLowerCase();
  return slug || "untitled-video";
}

export function isoTimestamp() {
  return new Date().toISOString().replaceAll(/[-:.TZ]/gu, "").slice(0, 14);
}

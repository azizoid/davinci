import { basename } from "node:path";
import { readFile } from "node:fs/promises";
import { requestProvider } from "./runtime.mjs";

const SCRIBE_URL = "https://api.elevenlabs.io/v1/speech-to-text";

export async function transcribeAudio(audioPath, options = {}) {
  const provider = options.provider || process.env.TRANSCRIBER;
  if (!provider) throw new Error("Set TRANSCRIBER=elevenlabs to send audio for transcription, or use edit --dry-run for an offline test.");

  if (provider === "mock") {
    if (!options.mockPath) throw new Error("Mock transcription requires --mock-transcript.");
    return JSON.parse(await readFile(options.mockPath, "utf8"));
  }

  if (provider !== "elevenlabs") {
    throw new Error(
      `Unsupported transcriber '${provider}'. The first E2E path supports 'elevenlabs' or 'mock'.`,
    );
  }

  const apiKey = process.env.ELEVENLABS_API_KEY;
  if (!apiKey) {
    throw new Error(
      "ELEVENLABS_API_KEY is required for the first E2E path. Put it in .env; do not commit it.",
    );
  }

  const form = new FormData();
  const audio = await readFile(audioPath);
  form.append("file", new Blob([audio], { type: "audio/wav" }), basename(audioPath));
  form.append("model_id", "scribe_v2");
  form.append("diarize", "false");
  form.append("tag_audio_events", "true");
  form.append("timestamps_granularity", "word");
  if (process.env.LANGUAGE_CODE) form.append("language_code", process.env.LANGUAGE_CODE);
  const suppliedKeyterms = [...new Set((options.keyterms || [])
    .map((term) => term.trim())
    .filter(Boolean))];
  const keyterms = suppliedKeyterms.filter((term) =>
    [...term].length < 50 &&
    term.split(/\s+/u).length <= 5 &&
    !/[<>{}\[\]\\]/u.test(term),
  ).slice(0, 1000);
  const rejectedKeytermCount = suppliedKeyterms.length - keyterms.length;
  if (rejectedKeytermCount > 0) {
    console.warn(`Ignored ${rejectedKeytermCount} transcription hint(s) that exceed ElevenLabs' 49-character limit.`);
  }
  for (const keyterm of keyterms) form.append("keyterms", keyterm);

  const body = await requestProvider("ElevenLabs Scribe", SCRIBE_URL, {
    method: "POST",
    headers: { "xi-api-key": apiKey },
    body: form,
  });
  return JSON.parse(body);
}

export function normalizeTranscript(raw, { origin = 0, duration = Infinity } = {}) {
  const toSourceInterval = (entry) => ({
    ...entry,
    start_s: Math.min(duration, Math.max(0, entry.start_s + origin)),
    end_s: Math.min(duration, Math.max(0, entry.end_s + origin)),
  });
  const withinPicture = (entry) => entry.end_s > entry.start_s;
  const rawEntries = (raw.words || [])
    .filter((word) => ["word", "spacing", "audio_event"].includes(word.type))
    .filter((word) => Number.isFinite(Number(word.start)) && Number.isFinite(Number(word.end)))
    .map((word) => ({
      type: word.type,
      text: typeof word.text === "string" ? word.text : "",
      start_s: Number(word.start),
      end_s: Number(word.end),
      speaker_id: word.speaker_id || null,
    }));
  const words = (raw.words || [])
    .filter(
      (word) =>
        word.type === "word" &&
        Number.isFinite(Number(word.start)) &&
        Number.isFinite(Number(word.end)) &&
        typeof word.text === "string",
    )
    .map((word, index) => ({
      id: `transcript-token-${String(index + 1).padStart(6, "0")}`,
      text: word.text,
      start_s: Number(word.start),
      end_s: Number(word.end),
      confidence: Number.isFinite(Number(word.logprob))
        ? Math.exp(Number(word.logprob))
        : null,
      speaker_id: word.speaker_id || null,
    }))
    .map(toSourceInterval)
    .filter(withinPicture);

  return {
    schema_version: "1.0",
    provider: raw.offline_dry_run ? "mock" : "elevenlabs",
    model: raw.offline_dry_run ? null : "scribe_v2",
    language_code: raw.language_code || null,
    language_probability: Number.isFinite(Number(raw.language_probability))
      ? Number(raw.language_probability)
      : null,
    text: (origin === 0 ? raw.text : null) || words.map((word) => word.text).join(" "),
    words,
    timing_markers: rawEntries.filter((entry) => entry.type !== "word").map(toSourceInterval).filter(withinPicture),
  };
}

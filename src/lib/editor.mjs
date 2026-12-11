import { pictureDurationSeconds } from "./plan.mjs";

const RESPONSES_URL = "https://api.openai.com/v1/responses";

const EDITOR_SYSTEM_PROMPT = `You are the editorial planner for an autonomous talking-head video editor.

Your job is to select the strongest coherent source ranges. You do not rewrite speech and you do not invent content.

Apply these priorities in order:
1. Preserve meaning, factual accuracy, qualifications, chronology, and intended tone.
2. Preserve complete, natural performances.
3. Improve clarity and pacing.
4. Remove tangents, redundant explanations, repeated setups, low-value detours, abandoned starts, and accidental repetitions when the transition remains truthful.
5. Keep content that advances the topic, adds necessary context, supports a claim, or provides a meaningful rhetorical or emotional beat.
6. Build a coherent progression such as hook, context, main point, supporting material, and conclusion when the source supports it.
7. Let duration emerge from the strongest coherent content. Do not target a fixed runtime or percentage reduction.
8. Do not remove valuable material merely to make the result shorter.
9. Keep intentional rhetorical repetition and meaningful conversational markers.
10. Use review ranges only when uncertainty could materially change meaning.
11. Select complete thought ranges, not merely phrases containing relevant words. Treat transcript text as imperfect evidence and use adjacent sentence context plus token timing/confidence. Remove an abandoned fragment only when a clear restart makes it unmistakable; retain complete meaningful words and do not guess from duration alone.
12. The speaker may use a slower, deliberate cadence. Do not cut ordinary inter-word gaps or sentence pauses just to make the delivery fast. Use the supplied cadence profile and each token's measured gaps to distinguish normal rhythm from outlier dead air.
13. A complete word drawn out for emphasis (for example, “thaaaat”) is meaningful speech: preserve it. Preserve meaningful repetition, rhetorical emphasis, and self-corrections. Distinguish those from abandoned starts. Only remove speech when the supplied context makes the mistake clear; otherwise keep it or mark it for review.
14. Prefer fewer, cleaner edits across complete thoughts. For a clear abandoned start, return a precise remove range aligned to its token timestamps and explain the restart evidence. Do not remove ordinary hesitations automatically.
15. Divide the selected narrative into useful chapters. Titles must be short, concrete, faithful to the spoken content, and ordered by their first source timestamp.

Do not plan B-roll, music, or generated speech. Plan only source-grounded dialogue selection and chapter timestamps.

Return source ranges using the supplied millisecond timestamps. Ranges must be ordered, non-overlapping, and grounded in the supplied phrase IDs. Keep ranges are the complete source material for the final assembly. Remove ranges explain content omitted from the selected assembly. Speech-level cleanup is your decision; no automatic filler/repetition removal will run after your plan. Use review ranges for ambiguous starts where cutting could change meaning.
Cite exactly the phrase IDs whose timed tokens overlap each range. For example, a spoken range at 100–400 ms overlapping tokens from phrase-000001 cites ["phrase-000001"]. A pause at 500–900 ms between the last token of phrase-000001 and the first token of phrase-000002 cites ["phrase-000001", "phrase-000002"]. A range entirely before or after speech cites its sole neighboring phrase.`;;

const EDITORIAL_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    keep_ranges: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          start_ms: { type: "integer", minimum: 0 },
          end_ms: { type: "integer", minimum: 1 },
          reason: { type: "string", minLength: 1 },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          phrase_ids: { type: "array", items: { type: "string" } },
        },
        required: ["start_ms", "end_ms", "reason", "confidence", "phrase_ids"],
      },
    },
    remove_ranges: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          start_ms: { type: "integer", minimum: 0 },
          end_ms: { type: "integer", minimum: 1 },
          reason: { type: "string", minLength: 1 },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          phrase_ids: { type: "array", items: { type: "string" } },
        },
        required: ["start_ms", "end_ms", "reason", "confidence", "phrase_ids"],
      },
    },
    review_ranges: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          start_ms: { type: "integer", minimum: 0 },
          end_ms: { type: "integer", minimum: 1 },
          reason: { type: "string", minLength: 1 },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          phrase_ids: { type: "array", items: { type: "string" } },
        },
        required: ["start_ms", "end_ms", "reason", "confidence", "phrase_ids"],
      },
    },
    chapters: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          start_ms: { type: "integer", minimum: 0 },
          title: { type: "string" },
        },
        required: ["start_ms", "title"],
      },
    },
    summary: { type: "string", minLength: 1 },
    warnings: { type: "array", items: { type: "string" } },
  },
  required: ["keep_ranges", "remove_ranges", "review_ranges", "chapters", "summary", "warnings"],
};

function cleanText(value) {
  return value.replaceAll(/\s+/gu, " ").trim();
}

function overlapTypes(startMs, endMs, observations) {
  const types = new Set();
  for (const observation of observations) {
    if (observation.end_ms <= startMs || observation.start_ms >= endMs) continue;
    for (const type of observation.types) {
      if (type !== "speech") types.add(type);
    }
  }
  return [...types].sort();
}

export function buildEditorialView(transcript, observations) {
  const phrases = [];
  let current = [];
  let phraseIndex = 1;
  const transcriptIndex = new Map(transcript.words.map((word, index) => [word.id, index]));
  const phraseGapThresholdSeconds = 0.5;
  const flush = () => {
    if (!current.length) return;
    const startMs = Math.round(current[0].start_s * 1000);
    const endMs = Math.max(startMs + 1, Math.round(current.at(-1).end_s * 1000));
    const text = cleanText(current.map((word) => word.text).join(" "));
    phrases.push({
      id: `phrase-${String(phraseIndex++).padStart(6, "0")}`,
      start_ms: startMs,
      end_ms: endMs,
      text,
      tokens: current.map((word) => {
        const wordIndex = transcriptIndex.get(word.id);
        const previousWord = transcript.words[wordIndex - 1];
        const nextWord = transcript.words[wordIndex + 1];
        return {
        id: word.id,
        text: word.text,
        start_ms: Math.round(word.start_s * 1000),
        end_ms: Math.max(Math.round(word.start_s * 1000) + 1, Math.round(word.end_s * 1000)),
        duration_ms: Math.max(1, Math.round((word.end_s - word.start_s) * 1000)),
        gap_before_ms: previousWord
          ? Math.max(0, Math.round((word.start_s - previousWord.end_s) * 1000))
          : null,
        gap_after_ms: nextWord
          ? Math.max(0, Math.round((nextWord.start_s - word.end_s) * 1000))
          : null,
        confidence: word.confidence ?? null,
        };
      }),
      observations: overlapTypes(startMs, endMs, observations.observations),
    });
    current = [];
  };

  for (const word of transcript.words) {
    const previous = current.at(-1);
    if (previous && (word.start_s - previous.end_s >= phraseGapThresholdSeconds || /[.!?][”’]?$/u.test(previous.text))) flush();
    current.push(word);
  }
  flush();

  const lines = [
    "# Editorial source view",
    "",
    "Each line is source-grounded. Timestamps are milliseconds. Do not invent or rewrite dialogue.",
    "",
  ];
  for (const phrase of phrases) {
    const tags = phrase.observations.length ? ` {${phrase.observations.join(",")}}` : "";
    lines.push(`${phrase.id} [${phrase.start_ms}-${phrase.end_ms}]${tags} ${phrase.text}`);
    lines.push(`  tokens: ${phrase.tokens.map((token) => `${JSON.stringify(token.text)}@${token.start_ms}-${token.end_ms}ms(dur=${token.duration_ms},gap_before=${token.gap_before_ms ?? "?"},gap_after=${token.gap_after_ms ?? "?"},conf=${token.confidence ?? "?"},${token.id})`).join(" ")}`);
  }
  const audioEvidence = observations.observations.filter((observation) => observation.types.includes("audio_event")
    || (observation.types.includes("pause_candidate")
      && observation.end_ms - observation.start_ms >= (observations.cadence?.phrase_gap_threshold_ms ?? 1200)));
  if (audioEvidence.length) lines.push("", "Audio evidence (including gaps between phrases):");
  for (const item of audioEvidence) {
    const interval = `${item.id} [${item.start_ms}-${item.end_ms}]`;
    if (item.types.includes("audio_event")) {
      lines.push(`${interval} audio event ${JSON.stringify(item.text)}`);
      continue;
    }
    const evidence = item.pause_evidence;
    const reasons = item.protection_reasons.join(", ") || "verified quiet outlier";
    const windows = evidence.activity_windows;
    const activity = windows.length
      ? `; ${windows.length} audible windows between ${windows[0].start_ms} and ${windows.at(-1).end_ms} ms`
      : "";
    lines.push(`${interval} pause candidate (${reasons})${activity}; evidence: ${item.evidence.join(", ")}`);
  }
  return { phrases, markdown: `${lines.join("\n")}\n` };
}

function responseText(body) {
  if (typeof body.output_text === "string") return body.output_text;
  const text = [];
  for (const item of body.output || []) {
    for (const content of item.content || []) {
      if (typeof content.text === "string") text.push(content.text);
    }
  }
  return text.join("\n");
}

export function validateRanges(plan, durationMs, phrases) {
  const tokens = phrases.flatMap((phrase) => phrase.tokens.map((token) => ({ ...token, phraseId: phrase.id })));
  const silentKeepAll = !tokens.length && plan.provider === "heuristic" && plan.keep_ranges?.length === 1
    && !plan.remove_ranges?.length && !plan.review_ranges?.length;
  for (const key of ["keep_ranges", "remove_ranges", "review_ranges"]) {
    let previous;
    for (const range of plan[key] || []) {
      if (!Number.isInteger(range.start_ms) || !Number.isInteger(range.end_ms)) {
        throw new Error(`Editorial planner returned non-integer ${key} timestamps.`);
      }
      if (range.start_ms < 0 || range.end_ms <= range.start_ms || range.end_ms > durationMs) {
        throw new Error(`Editorial planner returned an invalid ${key} range: ${JSON.stringify(range)}`);
      }
      const evidence = `${key} [${range.start_ms}, ${range.end_ms}) with phrase IDs ${JSON.stringify(range.phrase_ids)}`;
      if (previous && (range.start_ms < previous.start_ms
        || (key !== "review_ranges" && range.start_ms < previous.end_ms))) {
        throw new Error(`Editorial planner returned out-of-order or overlapping ranges: ${evidence}.`);
      }
      previous = range;
      const expected = rangePhraseIds(range, tokens);
      const hasEvidence = Boolean(expected.size) || (silentKeepAll && range.start_ms === 0 && range.end_ms === durationMs);
      if (!hasEvidence || !Array.isArray(range.phrase_ids) || new Set(range.phrase_ids).size !== expected.size
        || range.phrase_ids.some((id) => !expected.has(id))) {
        throw new Error(`Editorial planner returned invalid phrase evidence for ${evidence}. Expected ${JSON.stringify([...expected])}.`);
      }
    }
  }
  if (!plan.keep_ranges?.length) throw new Error("Editorial planner returned no keep ranges.");
  const chapters = plan.chapters || [];
  if (chapters.some((chapter) => !Number.isInteger(chapter.start_ms) || chapter.start_ms < 0 || chapter.start_ms >= durationMs || !chapter.title?.trim())) {
    throw new Error("Editorial planner returned an invalid chapter.");
  }
  if (chapters.some((chapter, index) => index > 0 && chapter.start_ms <= chapters[index - 1].start_ms)) {
    throw new Error("Editorial planner returned chapters out of order.");
  }
  return { ...plan, chapters };
}

function rangePhraseIds(range, tokens) {
  const overlapping = new Set();
  let before;
  let after;
  for (const token of tokens) {
    if (token.end_ms <= range.start_ms) {
      if (!before || token.end_ms > before.end_ms) before = token;
    } else if (token.start_ms >= range.end_ms) {
      if (!after || token.start_ms < after.start_ms) after = token;
    } else {
      overlapping.add(token.phraseId);
    }
  }
  if (overlapping.size) return overlapping;
  return new Set([before, after].filter(Boolean).map(({ phraseId }) => phraseId));
}

export async function createEditorialPlan(transcript, observations, probe, providerOverride) {
  const provider = providerOverride || process.env.EDITOR_PROVIDER || "openai";
  const view = buildEditorialView(transcript, observations);
  const durationMs = Math.ceil(pictureDurationSeconds(probe) * 1000);
  if (provider === "heuristic") {
    const plan = {
      schema_version: "1.0",
      provider,
      model: "deterministic-safe-cleanup",
      phrases: view.phrases,
      keep_ranges: [{ start_ms: 0, end_ms: durationMs, reason: "Keep source for deterministic test cleanup.", confidence: 1, phrase_ids: view.phrases.map((phrase) => phrase.id) }],
      remove_ranges: [],
      review_ranges: [],
      chapters: [],
      summary: "Heuristic dry-run: retain the full source and apply only safe deterministic cleanup.",
      warnings: ["This is not a content-selection pass."],
    };
    return validateRanges(plan, durationMs, view.phrases);
  }
  if (provider !== "openai") {
    throw new Error(`Unsupported editorial provider '${provider}'. Use 'openai' for the content planner.`);
  }
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is required for content-level editorial planning.");
  }

  const prompt = [
    `Source duration: ${durationMs} ms.`,
    `Speaker cadence profile: ${JSON.stringify(observations.cadence || {})}.`,
    "Profile: polished talking-head edit. Preserve this speaker's natural, potentially slower rhythm; remove only clearly excessive pauses, not ordinary gaps between deliberately spoken words.",
    "Avoid many short jump cuts. Select coherent thoughts and preserve complete breaths and enough room at each cut for comfortable speech. Preserve reactions in audio event or audible activity evidence. Mark uncertain audio passages with review_ranges.",
    "Inspect every token line when deciding speech cleanup. Spoken spellings and ASR text can be imperfect. Preserve stretched complete words (including emphasized ‘that’), purposeful repetition, and self-correction. A long token is not evidence of a mistake. Cut a mistaken start only when the token sequence and following restart clearly prove it was abandoned; otherwise keep it. Return a precise remove range for each clear abandoned start, and use review_ranges for ambiguity.",
    "Use gap_before_ms and gap_after_ms to see the actual timestamp space around a word. When the previous phrase naturally ends and the next clause works without an optional connector (for example, ‘yesterday, that AI limits…’ → ‘yesterday, AI limits…’), consider removing just that connector if the neighboring gaps make a clean join. Keep a meaningful grammatical word; never cut solely because a gap exists.",
    "Select the strongest complete narrative. Do not shorten it just to meet a duration target.",
    "Return chapter titles at their first retained sentence. Titles should be 2–6 words. Use an empty list if the recording has only one useful topic.",
    "",
    view.markdown,
  ].join("\n");
  const response = await fetch(RESPONSES_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: process.env.EDITOR_MODEL || "gpt-5.6",
      store: false,
      input: [
        { role: "system", content: [{ type: "input_text", text: EDITOR_SYSTEM_PROMPT }] },
        { role: "user", content: [{ type: "input_text", text: prompt }] },
      ],
      text: {
        format: {
          type: "json_schema",
          name: "editorial_plan",
          strict: true,
          schema: EDITORIAL_SCHEMA,
        },
      },
    }),
  });
  const bodyText = await response.text();
  if (!response.ok) throw new Error(`Editorial model returned ${response.status}: ${bodyText.slice(0, 600)}`);
  let body;
  try {
    body = JSON.parse(bodyText);
  } catch (error) {
    throw new Error("Editorial model returned invalid JSON response.", { cause: error });
  }
  let plan;
  try {
    plan = JSON.parse(responseText(body));
  } catch (error) {
    throw new Error("Editorial model output did not contain a valid editorial plan.", { cause: error });
  }
  return {
    schema_version: "1.0",
    provider,
    model: process.env.EDITOR_MODEL || "gpt-5.6",
    phrases: view.phrases,
    ...validateRanges(plan, durationMs, view.phrases),
  };
}

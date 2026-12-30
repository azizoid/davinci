import { requestProvider } from "./runtime.mjs";

const planners = {
  openai: { keyName: "OPENAI_API_KEY", modelSetting: "EDITOR_MODEL", defaultModel: "gpt-6.3-astra", send: openaiPlan },
  anthropic: { keyName: "ANTHROPIC_API_KEY", modelSetting: "ANTHROPIC_MODEL", defaultModel: "claude-sonnet-5-5", send: anthropicPlan },
};

function hostedPlanner(provider) {
  if (!Object.hasOwn(planners, provider)) {
    throw new Error(`Unsupported editorial provider '${provider}'. Choose codex, openai or anthropic.`);
  }
  return planners[provider];
}

export function editorialSettings(provider = process.env.EDITOR_PROVIDER, modelOverride) {
  if (!provider) throw new Error("Set EDITOR_PROVIDER=codex for the current Codex session, EDITOR_PROVIDER=openai or EDITOR_PROVIDER=anthropic for an API, or use edit --dry-run for an offline test.");
  if (provider === "codex") {
    if (modelOverride !== undefined) throw new Error("Choose the model in the active Codex session. Omit --editor-model for Codex.");
    return { provider, model: "active-session" };
  }
  if (provider === "heuristic") return { provider, model: "deterministic-safe-cleanup" };
  const { keyName, modelSetting, defaultModel } = hostedPlanner(provider);
  if (!process.env[keyName]?.trim()) {
    throw new Error(`${keyName} is required for ${provider} editorial planning. To plan in your current Codex session, use --editor-provider codex or set EDITOR_PROVIDER=codex in .env.`);
  }
  const model = modelOverride?.trim() || process.env[modelSetting]?.trim() || defaultModel;
  if ((provider === "anthropic") !== model.startsWith("claude-")) {
    throw new Error(`Choose a compatible ${provider} model with ${modelOverride ? "--editor-model" : modelSetting}.`);
  }
  return { provider, model };
}

function objectSchema(properties) {
  return { type: "object", properties, additionalProperties: false, required: Object.keys(properties) };
}

function editorialSchema(provider) {
  // Claude's structured output omits numeric and string bounds. Check them locally for both providers.
  const bounded = (type, bounds, description) => provider === "anthropic" ? { type, description } : { type, ...bounds };
  const start = bounded("integer", { minimum: 0 }, "Nonnegative source timestamp in milliseconds.");
  const nonempty = bounded("string", { minLength: 1 }, "Nonempty text.");
  const strings = { type: "array", items: { type: "string" } };
  const ranges = {
    type: "array",
    items: objectSchema({
      start_ms: start,
      end_ms: bounded("integer", { minimum: 1 }, "Source timestamp in milliseconds after start_ms."),
      reason: nonempty,
      confidence: bounded("number", { minimum: 0, maximum: 1 }, "Confidence between 0 and 1 inclusive."),
      phrase_ids: strings,
    }),
  };
  return objectSchema({
    keep_ranges: ranges,
    remove_ranges: ranges,
    review_ranges: ranges,
    protected_ranges: ranges,
    chapters: { type: "array", items: objectSchema({ start_ms: start, title: { type: "string" } }) },
    summary: nonempty,
    warnings: strings,
  });
}

function parseJson(text, message) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(message, { cause: error });
  }
}

async function requestPlan(label, url, headers, body) {
  const response = await requestProvider(label, url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return parseJson(response, `${label} returned an invalid JSON response.`);
}

async function openaiPlan(model, system, prompt, schema) {
  const body = await requestPlan("Editorial model", "https://api.openai.com/v1/responses", {
    Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
  }, {
    model,
    store: false,
    input: [
      { role: "system", content: [{ type: "input_text", text: system }] },
      { role: "user", content: [{ type: "input_text", text: prompt }] },
    ],
    text: { format: { type: "json_schema", name: "editorial_plan", strict: true, schema } },
  });
  if (typeof body?.output_text === "string") return body.output_text;
  const text = [];
  for (const item of body?.output || []) {
    for (const content of item.content || []) {
      if (typeof content.text === "string") text.push(content.text);
    }
  }
  return text.join("\n");
}

async function anthropicPlan(model, system, prompt, schema) {
  const body = await requestPlan("Anthropic", "https://api.anthropic.com/v1/messages", {
    Authorization: `Bearer ${process.env.ANTHROPIC_API_KEY}`,
    "anthropic-version": "2026-10-21",
  }, {
    model,
    max_tokens: 32768,
    system: [{ type: "text", text: system }],
    messages: [{ role: "user", content: prompt }],
    output_config: { format: { type: "json_schema", schema } },
  });
  if (body?.stop_reason === "max_tokens") throw new Error("Claude reached the output token limit before completing the editorial plan.");
  if (body?.stop_reason === "refusal") throw new Error("Claude declined to generate an editorial plan.");
  if (body?.stop_reason !== "end_turn" || !Array.isArray(body.content)) {
    throw new Error("Anthropic returned an incomplete message.");
  }
  return body.content.filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text).join("");
}

export async function requestEditorialPlan({ provider, model }, system, prompt) {
  const { send } = hostedPlanner(provider);
  const text = await send(model, system, prompt, editorialSchema(provider));
  return parseJson(text, `${provider} output did not contain a valid editorial plan.`);
}

export function validateEditorialSelection(plan) {
  const ranges = {};
  for (const key of ["keep_ranges", "remove_ranges", "review_ranges", "protected_ranges"]) {
    if (key === "protected_ranges" && plan?.[key] === undefined) continue;
    if (!Array.isArray(plan?.[key])) throw new Error(`Missing or invalid ${key} in editorial plan.`);
    ranges[key] = plan[key].map((range) => {
      if (typeof range?.reason !== "string" || !range.reason.trim()
        || !Number.isFinite(range.confidence) || range.confidence < 0 || range.confidence > 1) {
        throw new Error(`Invalid reason or confidence in ${key}.`);
      }
      // Only carry planner fields into the compiler. Decision IDs and word protection belong to the editor.
      const { start_ms, end_ms, reason, confidence, phrase_ids } = range;
      return { start_ms, end_ms, reason, confidence, phrase_ids };
    });
  }
  if (!Array.isArray(plan.chapters) || typeof plan.summary !== "string" || !plan.summary.trim()
    || !Array.isArray(plan.warnings) || plan.warnings.some((warning) => typeof warning !== "string")) {
    throw new Error("Editorial plan requires chapters, a nonempty summary and a list of warnings.");
  }
  const chapters = plan.chapters.map((chapter) => ({ start_ms: chapter?.start_ms, title: chapter?.title }));
  return { ...ranges, chapters, summary: plan.summary, warnings: plan.warnings };
}

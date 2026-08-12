// ---------------------------------------------------------
// Generation provider
//   The RAG pipeline calls generateText() and never touches a
//   vendor SDK directly. Adding another provider means adding
//   an adapter here plus a branch in generateText().
// ---------------------------------------------------------

import Anthropic from "@anthropic-ai/sdk";
import { numberFromEnv } from "./config.js";

const PROVIDER = (process.env.LLM_PROVIDER || "anthropic").trim().toLowerCase();
const SUPPORTED_PROVIDERS = ["anthropic"];

const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL || "claude-opus-5";

// Anthropic requires max_tokens. It bounds thinking plus visible text together,
// so leave enough room that the JSON answer is never truncated mid-object.
const MAX_TOKENS = numberFromEnv("ANTHROPIC_MAX_TOKENS", 4096, {
  min: 256,
  max: 128000,
  integer: true
});

// Optional. Only sent when set, because not every model accepts it.
const VALID_EFFORT = ["low", "medium", "high", "xhigh", "max"];
const EFFORT = (() => {
  const raw = (process.env.ANTHROPIC_EFFORT || "").trim().toLowerCase();
  if (!raw) return null;
  if (VALID_EFFORT.includes(raw)) return raw;
  console.warn(
    `Invalid ANTHROPIC_EFFORT="${raw}" — expected one of ${VALID_EFFORT.join(", ")}. Ignoring it.`
  );
  return null;
})();

let client = null;

if (!SUPPORTED_PROVIDERS.includes(PROVIDER)) {
  // Documented degraded mode: the server still starts and serves mock answers
  // rather than failing at boot on a config typo.
  console.warn(
    `Unsupported LLM_PROVIDER "${PROVIDER}" — supported: ${SUPPORTED_PROVIDERS.join(", ")}. Falling back to mock responses.`
  );
} else if (!process.env.ANTHROPIC_API_KEY) {
  console.warn("No ANTHROPIC_API_KEY found. Using mock responses only.");
} else {
  client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  console.log(
    `Generation provider "${PROVIDER}" initialized with model ${ANTHROPIC_MODEL}.`
  );
}

export function llmReady() {
  return client !== null;
}

export function llmProvider() {
  return PROVIDER;
}

export function llmModel() {
  return ANTHROPIC_MODEL;
}

// Takes one fully assembled prompt and returns the model's text.
export async function generateText(prompt) {
  if (!client) throw new Error("No generation provider is configured.");
  if (PROVIDER === "anthropic") return generateWithAnthropic(prompt);
  throw new Error(`Unsupported LLM_PROVIDER "${PROVIDER}".`);
}

async function generateWithAnthropic(prompt) {
  const request = {
    model: ANTHROPIC_MODEL,
    max_tokens: MAX_TOKENS,
    messages: [{ role: "user", content: prompt }]
  };

  if (EFFORT) {
    request.output_config = { effort: EFFORT };
  }

  const message = await client.messages.create(request);

  // content is a list of blocks (text, thinking, ...); keep the text ones.
  return (message.content || [])
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();
}

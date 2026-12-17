/** Providers and models a user may bring their own key for (L18); the first model is the provider default. */
export const MODEL_CATALOG = [
  { id: "groq", label: "Groq", models: ["groq/qwen/qwen3.8-27b"] },
  { id: "openai", label: "OpenAI", models: ["openai/gpt-6-luna", "openai/gpt-6.1-terra"] },
  { id: "anthropic", label: "Anthropic", models: ["anthropic/claude-haiku-5-5", "anthropic/claude-sonnet-5-5"] },
  { id: "gemini", label: "Google Gemini", models: ["gemini/gemini-3.8-flash", "gemini/gemini-3.1-flash-lite"] },
] as const;

export const MAX_API_KEY_CHARS = 500;
const PROVIDER_IDS = MODEL_CATALOG.map((p) => p.id);

export const byokUnavailable = {
  error: "byok_unavailable",
  message: "Own API keys are not enabled on this server",
};

export function listProviders() {
  return MODEL_CATALOG.map((p) => ({ id: p.id, label: p.label, models: [...p.models], default: p.models[0] }));
}

export type ParsedApiKeyInput =
  | { ok: true; provider: string; model: string; apiKey: string }
  | { ok: false; message: string };

export function parseApiKeyInput(input: unknown): ParsedApiKeyInput {
  const body = typeof input === "object" && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const entry = MODEL_CATALOG.find((p) => p.id === body.provider);
  if (!entry) return { ok: false, message: `provider must be one of ${PROVIDER_IDS.join(", ")}` };
  if (body.model !== undefined && typeof body.model !== "string") return { ok: false, message: "model must be a string" };
  const model = body.model ?? entry.models[0];
  if (!(entry.models as readonly string[]).includes(model)) {
    return { ok: false, message: `model is not available for ${entry.id}` };
  }
  if (typeof body.api_key !== "string") return { ok: false, message: "api_key must be a string" };
  const apiKey = body.api_key.trim();
  if (apiKey.length < 1 || apiKey.length > MAX_API_KEY_CHARS) {
    return { ok: false, message: `api_key must be between 1 and ${MAX_API_KEY_CHARS} characters` };
  }
  return { ok: true, provider: entry.id, model, apiKey };
}

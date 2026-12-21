import type { Usage, User } from "../../lib/types";

const PROVIDER_LABELS: Record<string, string> = {
  groq: "Groq",
  openai: "OpenAI",
  anthropic: "Anthropic",
  gemini: "Google Gemini",
};

/** Text for the quota, or for the provider whose key is in use. */
export function usageLabel(u: Usage): string {
  if (u.byok) return `Using your ${PROVIDER_LABELS[u.byok.provider] ?? u.byok.provider} key`;
  return `${Math.max(u.limit - u.used, 0)} of ${u.limit} free questions left today`;
}

export function initials(user: User): string {
  const parts = user.name.trim().split(/\s+/).filter(Boolean);
  const letters = parts.length > 1 ? parts[0]![0]! + parts[parts.length - 1]![0]! : (parts[0] ?? user.email).slice(0, 2);
  return letters.toUpperCase();
}

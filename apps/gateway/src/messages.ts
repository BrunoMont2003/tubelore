import { z } from "zod";
import type { ChatMessage } from "./adapters/types.js";

export const MAX_MESSAGES = 20;
export const MAX_CONTENT_CHARS = 4000;

const message = z.object({
  role: z.enum(["user", "assistant"], { message: "message role must be user or assistant" }),
  content: z
    .string({ message: "message content must be a string" })
    .min(1, "message content must not be empty")
    .max(MAX_CONTENT_CHARS, `message content must be at most ${MAX_CONTENT_CHARS} characters`),
});

const body = z.object({
  messages: z
    .array(message, { required_error: "messages is required", invalid_type_error: "messages must be an array" })
    .min(1, "messages must contain at least 1 message")
    .max(MAX_MESSAGES, `messages must contain at most ${MAX_MESSAGES} messages`)
    .refine((m) => m[m.length - 1]?.role === "user", "last message must have role user"),
  deep: z.boolean({ message: "deep must be a boolean" }).default(false),
});

export type ParsedMessages = { ok: true; messages: ChatMessage[]; deep: boolean } | { ok: false; message: string };

export function parseMessagesBody(input: unknown): ParsedMessages {
  const result = body.safeParse(input);
  if (result.success) return { ok: true, messages: result.data.messages, deep: result.data.deep };
  return { ok: false, message: result.error.issues[0]?.message ?? "invalid request" };
}

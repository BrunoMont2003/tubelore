import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getTelegram,
  linkTelegram,
  TelegramUnavailableError,
  UnauthorizedError,
  unlinkTelegram,
} from "../src/lib/api";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function stubFetch(res: Response) {
  const fn = vi.fn(async () => res);
  vi.stubGlobal("fetch", fn);
  return fn;
}

function lastCall(f: ReturnType<typeof stubFetch>): [string, RequestInit | undefined] {
  return f.mock.calls[0] as unknown as [string, RequestInit | undefined];
}

const UNAVAILABLE = { error: "telegram_unavailable", message: "Telegram is not enabled on this server" };

afterEach(() => vi.unstubAllGlobals());

describe("telegram api", () => {
  it("getTelegram GETs /v1/me/telegram for both shapes", async () => {
    const unlinked = { bot_username: "tubelore_bot", linked: false };
    const f = stubFetch(json(200, unlinked));
    expect(await getTelegram()).toEqual(unlinked);
    expect(lastCall(f)[0]).toBe("/v1/me/telegram");
    const linked = {
      bot_username: "tubelore_bot",
      linked: true,
      username: "ann",
      linked_at: "t",
      workspace: { id: "w1", name: "Main" },
    };
    stubFetch(json(200, linked));
    expect(await getTelegram()).toEqual(linked);
  });

  it("linkTelegram POSTs /v1/me/telegram/link and returns url and expires_at", async () => {
    const body = { url: "https://t.me/tubelore_bot?start=abc", expires_at: "2026-12-18T10:10:00.000Z" };
    const f = stubFetch(json(201, body));
    expect(await linkTelegram()).toEqual(body);
    const [path, init] = lastCall(f);
    expect(path).toBe("/v1/me/telegram/link");
    expect(init?.method).toBe("POST");
  });

  it("unlinkTelegram DELETEs and accepts 204", async () => {
    const f = stubFetch(new Response(null, { status: 204 }));
    await unlinkTelegram();
    const [path, init] = lastCall(f);
    expect(path).toBe("/v1/me/telegram");
    expect(init?.method).toBe("DELETE");
  });

  it("503 telegram_unavailable is a TelegramUnavailableError on every call", async () => {
    for (const call of [() => getTelegram(), () => linkTelegram(), () => unlinkTelegram()]) {
      stubFetch(json(503, UNAVAILABLE));
      await expect(call()).rejects.toBeInstanceOf(TelegramUnavailableError);
    }
  });

  it("other 503s stay plain errors", async () => {
    stubFetch(json(503, { error: "brain_unavailable", message: "Brain is down" }));
    const err = await getTelegram().catch((e) => e);
    expect(err).not.toBeInstanceOf(TelegramUnavailableError);
    expect(err.message).toBe("Brain is down");
  });

  it("401 is UnauthorizedError", async () => {
    for (const call of [() => getTelegram(), () => linkTelegram(), () => unlinkTelegram()]) {
      stubFetch(json(401, {}));
      await expect(call()).rejects.toBeInstanceOf(UnauthorizedError);
    }
  });
});

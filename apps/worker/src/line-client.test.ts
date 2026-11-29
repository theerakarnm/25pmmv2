import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { Cause, Context, Effect, Exit, Option, Redacted } from "effect";
import { LineUnavailable } from "./errors.ts";
import { openLocalWorkerEnv, type LocalWorkerEnv } from "./local-d1.ts";
import { LineClient, LineClientLive, type FetchLine } from "./services.ts";
import { seedStaff } from "./test-support.ts";
import worker from "./worker.ts";

const ENCRYPTION_KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const BOOTSTRAP_TOKEN = "fake-bootstrap-token";
const SECRET = "fake-channel-secret";
const TOKEN = "fake-channel-token-9f3";
const BOT_USER_ID = "U-bot-real";
const BASIC_ID = "@clinic-basic";
const PATIENT_LINE_ID = "U-patient/1";

describe("worker entry with the real LINE client", () => {
  let local: LocalWorkerEnv;
  let env: Env;
  let sentBodies: unknown[] = [];
  let lineRequests: string[] = [];
  const realFetch = globalThis.fetch;

  const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    lineRequests.push(`${method} ${url}`);
    if (method === "GET" && url === "https://api.line.me/v2/bot/info") {
      return Response.json({ userId: BOT_USER_ID, basicId: BASIC_ID, displayName: "Clinic" });
    }
    if (method === "GET" && url === `https://api.line.me/v2/bot/profile/${encodeURIComponent(PATIENT_LINE_ID)}`) {
      return Response.json({ userId: PATIENT_LINE_ID, displayName: "Somchai Fake", pictureUrl: "https://profile.test/somchai.png" });
    }
    throw new Error(`unexpected LINE request ${method} ${url}`);
  };

  beforeAll(async () => {
    local = await openLocalWorkerEnv();
    const events = { sendBatch: async (messages: { body: unknown }[]) => void sentBodies.push(...messages.map((message) => message.body)) };
    // The fake stands in for the Queue binding; the test feeds recorded bodies to worker.queue by hand.
    env = { ...local.env, ENCRYPTION_KEY, SUPERADMIN_BOOTSTRAP_TOKEN: BOOTSTRAP_TOKEN, EVENTS_QUEUE: events as unknown as Queue };
  }, 30_000);

  afterAll(async () => {
    globalThis.fetch = realFetch;
    await local.dispose();
  });

  const request = (method: string, path: string, init: { cookie?: string; bearer?: string; body?: string; headers?: Record<string, string> } = {}) => {
    const headers = new Headers({ "content-type": "application/json", ...init.headers });
    if (init.cookie !== undefined) headers.set("cookie", init.cookie);
    if (init.bearer !== undefined) headers.set("authorization", `Bearer ${init.bearer}`);
    const options: RequestInit = { method, headers };
    if (init.body !== undefined) options.body = init.body;
    // The Workers type wants incoming-request cf properties that a constructed Request lacks.
    return worker.fetch(new Request(`https://api.test${path}`, options) as unknown as Parameters<typeof worker.fetch>[0], env);
  };

  test("saving LINE settings verifies the token, and a follow event creates the patient", async () => {
    globalThis.fetch = fakeFetch as unknown as typeof fetch;
    try {
      const created = await request("POST", "/organizations", {
        bearer: BOOTSTRAP_TOKEN,
        body: JSON.stringify({ name: "Clinic", lineChannelId: "chan-initial", lineChannelSecret: "initial-secret", lineChannelToken: "initial-token", timezone: "Asia/Bangkok" }),
      });
      const { id: orgId } = (await created.json()) as { id: string };
      const cookie = await seedStaff(env.DB, orgId, "admin-1", "ADMIN");

      const saved = await request("PUT", "/settings/line", {
        cookie,
        body: JSON.stringify({ lineChannelId: "chan-real", lineChannelSecret: SECRET, lineChannelToken: TOKEN }),
      });
      expect(saved.status).toBe(200);
      expect(await saved.json()).toMatchObject({ lineChannelId: "chan-real", lineBasicId: BASIC_ID });

      const body = JSON.stringify({
        destination: BOT_USER_ID,
        events: [{ type: "follow", webhookEventId: "evt-1", timestamp: 1_800_000_000_000, source: { type: "user", userId: PATIENT_LINE_ID } }],
      });
      const signature = createHmac("sha256", SECRET).update(body).digest("base64");
      const webhook = await request("POST", "/line/webhook", { headers: { "x-line-signature": signature }, body });
      expect(webhook.status).toBe(200);
      expect(sentBodies).toHaveLength(1);

      let acked = 0;
      let retried = 0;
      const batch = {
        queue: "25pmm-events",
        messages: sentBodies.map((messageBody, index) => ({
          id: String(index),
          timestamp: new Date(0),
          attempts: 1,
          body: messageBody,
          ack: () => void (acked += 1),
          retry: () => void (retried += 1),
        })),
        ackAll: () => {},
        retryAll: () => {},
      };
      await worker.queue(batch as unknown as MessageBatch, env);
      expect({ acked, retried }).toEqual({ acked: 1, retried: 0 });

      const listing = await request("GET", "/patients", { cookie });
      expect(listing.status).toBe(200);
      const { patients } = (await listing.json()) as { patients: { displayName: string; pictureUrl: string | null }[] };
      expect(patients).toMatchObject([{ displayName: "Somchai Fake", pictureUrl: "https://profile.test/somchai.png" }]);
      expect(lineRequests.every((entry) => entry.startsWith("GET https://api.line.me/v2/bot/"))).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
    }
  }, 30_000);
});

type Call = { url: string; init: RequestInit };
type Reply = Response | "network-error";

function fakeFetchLine(reply: Reply): { fetchLine: FetchLine; calls: Call[] } {
  const calls: Call[] = [];
  const fetchLine: FetchLine = async (url, init) => {
    calls.push({ url, init });
    if (reply === "network-error") throw new Error(`socket closed for ${url}`);
    return reply;
  };
  return { fetchLine, calls };
}

const token = Redacted.make("secret-token-abc");

const useClient = <A, E>(fetchLine: FetchLine, use: (client: Context.Tag.Service<typeof LineClient>) => Effect.Effect<A, E>) =>
  Effect.runPromiseExit(Effect.flatMap(LineClient, use).pipe(Effect.provide(LineClientLive(fetchLine))));

const verify = (reply: Reply) => {
  const { fetchLine, calls } = fakeFetchLine(reply);
  return { calls, exit: useClient(fetchLine, (client) => client.verifyToken(token)) };
};

const profile = (reply: Reply, userId = "U1") => {
  const { fetchLine, calls } = fakeFetchLine(reply);
  return { calls, exit: useClient(fetchLine, (client) => client.getProfile(token, userId)) };
};

async function expectUnavailable(exit: Promise<Exit.Exit<unknown, unknown>>): Promise<void> {
  const settled = await exit;
  if (!Exit.isFailure(settled)) throw new Error("expected a LineUnavailable failure");
  expect(Cause.failureOption(settled.cause).pipe(Option.getOrNull)).toBeInstanceOf(LineUnavailable);
  expect(Cause.pretty(settled.cause)).not.toContain("secret-token-abc");
  expect(JSON.stringify(settled.cause)).not.toContain("secret-token-abc");
}

async function success<A>(exit: Promise<Exit.Exit<A, unknown>>): Promise<A> {
  const settled = await exit;
  if (!Exit.isSuccess(settled)) throw new Error("expected success");
  return settled.value;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const text = (body: string, status: number) => new Response(body, { status });

describe("LineClientLive.verifyToken", () => {
  test("asks LINE for the bot info with the bearer token and a timeout signal", async () => {
    const { calls, exit } = verify(json({ userId: "Ubot", basicId: "@basic", displayName: "x", premiumId: "y" }));
    expect(await success(exit)).toEqual({ _tag: "Accepted", basicId: "@basic", botUserId: "Ubot" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.line.me/v2/bot/info");
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe("Bearer secret-token-abc");
    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  test("a 401 means the token is rejected", async () => {
    expect(await success(verify(text("nope", 401)).exit)).toEqual({ _tag: "Rejected" });
  });

  test.each([403, 429, 500])("a %d means LINE is unavailable", async (status) => {
    await expectUnavailable(verify(text("busy", status)).exit);
  });

  test("a network failure means LINE is unavailable", async () => {
    await expectUnavailable(verify("network-error").exit);
  });

  test("a timed-out fetch means LINE is unavailable", async () => {
    const timedOut: FetchLine = async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    };
    await expectUnavailable(useClient(timedOut, (client) => client.verifyToken(token)));
  });

  test("an unreadable or wrong-shape 200 means LINE is unavailable", async () => {
    await expectUnavailable(verify(text("<html>", 200)).exit);
    await expectUnavailable(verify(json({ userId: "Ubot" })).exit);
    await expectUnavailable(verify(json({ userId: 1, basicId: "@b" })).exit);
  });
});

describe("LineClientLive.getProfile", () => {
  test("asks LINE for the encoded user's profile with the bearer token and a timeout signal", async () => {
    const { calls, exit } = profile(json({ displayName: "Somchai", pictureUrl: "https://p.test/a.png", statusMessage: "hi" }), "U/1 ?");
    expect(await success(exit)).toEqual(Option.some({ displayName: "Somchai", pictureUrl: "https://p.test/a.png" }));
    expect(calls[0]?.url).toBe("https://api.line.me/v2/bot/profile/U%2F1%20%3F");
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe("Bearer secret-token-abc");
    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  test("a profile without a picture has a null picture url", async () => {
    expect(await success(profile(json({ displayName: "Somchai" })).exit)).toEqual(Option.some({ displayName: "Somchai", pictureUrl: null }));
  });

  test.each([404, 400, 401, 403])("a %d means no profile", async (status) => {
    expect(await success(profile(text("refused", status)).exit)).toEqual(Option.none());
  });

  test.each([429, 500])("a %d means LINE is unavailable", async (status) => {
    await expectUnavailable(profile(text("busy", status)).exit);
  });

  test("a network failure means LINE is unavailable", async () => {
    await expectUnavailable(profile("network-error").exit);
  });

  test("a timed-out fetch means LINE is unavailable", async () => {
    const timedOut: FetchLine = async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    };
    await expectUnavailable(useClient(timedOut, (client) => client.getProfile(token, "U1")));
  });

  test("an unreadable or wrong-shape 200 means LINE is unavailable", async () => {
    await expectUnavailable(profile(text("<html>", 200)).exit);
    await expectUnavailable(profile(json({ pictureUrl: "https://p.test/a.png" })).exit);
    await expectUnavailable(profile(json({ displayName: 5 })).exit);
  });
});

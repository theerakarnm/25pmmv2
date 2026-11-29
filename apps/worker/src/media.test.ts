import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { makeFakeBucket, type FakeBucket } from "./fake-bucket.ts";
import { openLocalWorkerEnv, type LocalWorkerEnv } from "./local-d1.ts";
import { Clock, Crypto, CryptoLive, LineClient, type PushRequest } from "./services.ts";
import { exec, rows, seedOrg, seedStaff, seedUser } from "./test-support.ts";
import { makeHandler, makeQueueHandler, makeScheduledHandler } from "./worker.ts";

const ENCRYPTION_KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const MEDIA_BASE_URL = "https://media.test";
const NOW = 1_796_094_000_000;
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let local: LocalWorkerEnv;
let env: Env;
let bucket: FakeBucket;
let handler: (request: Request) => Promise<Response>;
let staff: string;
let now = NOW;
let pushes: PushRequest[] = [];

const clock = Layer.succeed(Clock, { nowMs: Effect.sync(() => now) });
const fakeLine = Layer.succeed(LineClient, {
  push: (request) => {
    pushes.push(request);
    return Effect.succeed({ _tag: "Accepted" });
  },
  verifyToken: () => Effect.die(new Error("verifyToken is not used")),
  getProfile: () => Effect.die(new Error("getProfile is not used")),
});

beforeAll(async () => {
  local = await openLocalWorkerEnv();
  env = { ...local.env, ENCRYPTION_KEY, MEDIA_BASE_URL };
}, 30_000);

afterAll(async () => {
  await local.dispose();
});

async function encryptedToken(orgId: string): Promise<string> {
  const program = Effect.gen(function* () {
    const crypto = yield* Crypto;
    return yield* crypto.encrypt(Uint8Array.from(atob(ENCRYPTION_KEY), (c) => c.charCodeAt(0)), "fake-line-token", `25pmm:line_channel_token:${orgId}:v1`);
  });
  return Effect.runPromise(program.pipe(Effect.provide(CryptoLive)));
}

beforeEach(async () => {
  const db = local.env.DB;
  for (const table of ["scheduled_jobs", "user_protocols", "protocol_details", "protocols", "users", "sessions", "staff_users", "organizations"]) await exec(db, `DELETE FROM ${table}`);
  await seedOrg(db, "org-a");
  await exec(db, "UPDATE organizations SET line_channel_token = ? WHERE id = 'org-a'", await encryptedToken("org-a"));
  staff = await seedStaff(db, "org-a", "staff-a", "STAFF");
  await seedUser(db, "org-a", "patient-a");
  bucket = makeFakeBucket();
  now = NOW;
  pushes = [];
  handler = makeHandler(env, fakeLine, bucket.layer, clock);
});

const send = (method: string, path: string, init: { cookie?: string; body?: unknown } = {}) =>
  handler(
    new Request(`https://api.test${path}`, {
      method,
      headers: { "content-type": "application/json", ...(init.cookie === undefined ? {} : { cookie: init.cookie }) },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    }),
  );

async function upload(kind: string, type: string, bytes: Uint8Array): Promise<string> {
  const response = await handler(
    new Request(`https://api.test/uploads?kind=${kind}`, { method: "POST", headers: { "content-type": type, "content-length": String(bytes.length), cookie: staff }, body: bytes }),
  );
  expect(response.status).toBe(201);
  return ((await response.json()) as { key: string }).key;
}

const daily = { repeatType: "DAILY", repeatUntil: "PROTOCOL_EXPIRY", sendTime: "09:00" };

/** Applies a protocol of the given messages to the patient, then delivers every job it created. */
async function deliverApplied(messages: Record<string, unknown>[]): Promise<void> {
  const created = await send("POST", "/protocols", { cookie: staff, body: { name: "P", condition: "C", expiryDays: 1, messages: messages.map((m, i) => ({ order: i + 1, ...daily, ...m })) } });
  const { id: protocolId } = (await created.json()) as { id: string };
  const applied = await send("POST", "/applications", { cookie: staff, body: { patientId: "patient-a", protocolId } });
  expect(applied.status).toBe(201);
  const due = await rows<{ id: string; scheduled_at: number }>(local.env.DB, "SELECT id, scheduled_at FROM scheduled_jobs ORDER BY id");
  now = Math.min(...due.map((job) => job.scheduled_at)) - MINUTE;
  await makeScheduledHandler(clock)({} as ScheduledController, env);
  const queue = makeQueueHandler(fakeLine, clock);
  for (const job of due) {
    const message = { id: "m", timestamp: new Date(0), attempts: 1, body: { jobId: job.id }, ack: () => {}, retry: () => {} };
    await queue({ queue: "25pmm-dispatch", messages: [message], ackAll: () => {}, retryAll: () => {} } as unknown as MessageBatch, env);
  }
}

const sentBody = (index = 0): Record<string, string> => pushes[index]!.message as unknown as Record<string, string>;

describe("media in a pushed message", () => {
  test("a video and its preview both reach LINE as signed https URLs", async () => {
    const video = await upload("video", "video/mp4", new Uint8Array([9, 9]));
    const preview = await upload("preview", "image/jpeg", new Uint8Array([8]));

    await deliverApplied([{ messageType: "VIDEO", content: video, previewUrl: preview }]);

    expect(sentBody().content!.startsWith(`${MEDIA_BASE_URL}/media/${video}?`)).toBe(true);
    expect(sentBody().previewUrl!.startsWith(`${MEDIA_BASE_URL}/media/${preview}?`)).toBe(true);
  });

  test("an uploaded image reaches LINE as a signed https URL that this Worker serves", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    const key = await upload("image", "image/png", bytes);

    await deliverApplied([{ messageType: "IMAGE", content: key }]);

    const url = sentBody().content!;
    expect(url.startsWith(`${MEDIA_BASE_URL}/media/${key}?`)).toBe(true);
    expect(sentBody().previewUrl).toBeNull();
    const served = await handler(new Request(url));
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(bytes);
  });
});

const UUID = "00000000-0000-4000-8000-000000000001";
const KEY = `org-a/${UUID}.png`;
const BYTES = Uint8Array.from({ length: 100 }, (_, i) => i);

const hmac = async (key: Uint8Array, text: string): Promise<Uint8Array> => {
  const imported = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, new TextEncoder().encode(text)));
};
const base64Url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Signs the way the Worker documents it, independently of the code under test. */
async function link(key: string, expires = now + HOUR): Promise<URL> {
  const master = Uint8Array.from(atob(ENCRYPTION_KEY), (c) => c.charCodeAt(0));
  const signature = await hmac(await hmac(master, "25pmm:media-url:v1"), `v1\n${key}\n${expires}`);
  return new URL(`${MEDIA_BASE_URL}/media/${key}?expires=${expires}&signature=${base64Url(signature)}`);
}

const fetchMedia = (url: URL, init: RequestInit = {}) => handler(new Request(url, init));
const storeObject = (key = KEY, contentType = "image/png") => bucket.objects.set(key, { size: BYTES.length, contentType, bytes: BYTES });
const bytesOf = async (response: Response) => Array.from(new Uint8Array(await response.arrayBuffer()));

describe("GET /media", () => {
  test("refuses every unusable link with the same empty 403 and never reads the object", async () => {
    storeObject();
    storeObject(`org-b/${UUID}.png`);
    const good = await link(KEY);
    const withParam = (name: string, value: string | null) => {
      const url = new URL(good);
      if (value === null) url.searchParams.delete(name);
      else url.searchParams.set(name, value);
      return url;
    };
    const otherOrg = new URL(good.href.replace("/org-a/", "/org-b/"));
    const otherName = new URL(good.href.replace(UUID, "00000000-0000-4000-8000-000000000002"));
    const forged = withParam("signature", base64Url(new Uint8Array(32)));
    const expired = await link(KEY, now - 1);
    const cases = [forged, otherOrg, otherName, expired, withParam("expires", null), withParam("signature", null), withParam("expires", "later"), withParam("signature", "***"), new URL(`${MEDIA_BASE_URL}/media/org-a/${UUID}.exe`)];

    for (const url of cases) {
      const response = await fetchMedia(url);
      expect([response.status, (await response.text()).length]).toEqual([403, 0]);
    }
    expect(bucket.gets).toEqual([]);
    expect(bucket.heads).toEqual([]);
  });

  test("a valid link serves the object with its type from the extension, not from stored metadata", async () => {
    storeObject(KEY, "text/html");

    const response = await fetchMedia(await link(KEY, now + 2 * DAY));

    expect(response.status).toBe(200);
    expect(await bytesOf(response)).toEqual(Array.from(BYTES));
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "image/png",
      "x-content-type-options": "nosniff",
      "accept-ranges": "bytes",
      "content-length": "100",
      "cache-control": "private, max-age=86400",
    });
  });

  test("caches no longer than the link lives", async () => {
    storeObject();
    const response = await fetchMedia(await link(KEY, now + 90_000));
    expect(response.headers.get("cache-control")).toBe("private, max-age=90");
  });

  test.each([
    ["bytes=10-19", "bytes 10-19/100", 10, 19],
    ["bytes=90-", "bytes 90-99/100", 90, 99],
    ["bytes=-5", "bytes 95-99/100", 95, 99],
    ["bytes=95-500", "bytes 95-99/100", 95, 99],
  ])("answers %s with 206 and only those bytes", async (range, contentRange, from, to) => {
    storeObject();

    const response = await fetchMedia(await link(KEY), { headers: { range } });

    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(contentRange);
    expect(response.headers.get("content-length")).toBe(String(to - from + 1));
    expect(await bytesOf(response)).toEqual(Array.from(BYTES.slice(from, to + 1)));
  });

  test("answers an out of bounds range with 416", async () => {
    storeObject();
    const response = await fetchMedia(await link(KEY), { headers: { range: "bytes=100-" } });
    expect([response.status, response.headers.get("content-range")]).toEqual([416, "bytes */100"]);
  });

  test.each(["bytes=0-1,5-6", "bytes=abc", "items=0-1", "bytes=9-3"])("ignores the range %s and sends everything", async (range) => {
    storeObject();
    const response = await fetchMedia(await link(KEY), { headers: { range } });
    expect([response.status, (await bytesOf(response)).length]).toEqual([200, 100]);
  });

  test("HEAD answers the headers without a body or an object read", async () => {
    storeObject();

    const response = await fetchMedia(await link(KEY), { method: "HEAD" });

    expect([response.status, response.headers.get("content-length"), (await response.text()).length]).toEqual([200, "100", 0]);
    expect(bucket.gets).toEqual([]);
  });

  test("answers 404 for a valid link to a missing object, 405 for other methods", async () => {
    expect((await fetchMedia(await link(KEY))).status).toBe(404);
    storeObject();
    expect((await fetchMedia(await link(KEY), { method: "POST" })).status).toBe(405);
  });

  test("answers 503 when the bucket fails and logs without the link", async () => {
    bucket = makeFakeBucket({ headFailure: "unavailable" });
    handler = makeHandler(env, fakeLine, bucket.layer, clock);
    const logged: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
    try {
      const url = await link(KEY);
      expect((await fetchMedia(url)).status).toBe(503);
      expect(logged.join("\n")).toContain("media bucket read failed");
      expect(logged.join("\n")).not.toContain(url.searchParams.get("signature") ?? "?");
    } finally {
      console.log = original;
    }
  });

  test("refuses every link when ENCRYPTION_KEY is missing", async () => {
    storeObject();
    handler = makeHandler({ ...local.env, MEDIA_BASE_URL }, fakeLine, bucket.layer, clock);
    expect((await fetchMedia(await link(KEY))).status).toBe(403);
  });
});

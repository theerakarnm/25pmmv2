import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Layer, Option } from "effect";
import { makeFakeBucket, type FakeBucket } from "./fake-bucket.ts";
import { openLocalWorkerEnv, type LocalWorkerEnv } from "./local-d1.ts";
import { resolveMedia } from "./media.ts";
import { Clock, ConfigLive, Crypto, CryptoLive, LineClient, type PushRequest } from "./services.ts";
import { exec, rows, seedOrg, seedStaff, seedUser } from "./test-support.ts";
import { makeHandler, makeQueueHandler, makeScheduledHandler } from "./worker.ts";

const ENCRYPTION_KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const MEDIA_BASE_URL = "https://media.test";
const NOW = 1_796_094_000_000;
const MINUTE = 60_000;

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
  test("a video and its preview both reach LINE as public URLs", async () => {
    const video = await upload("video", "video/mp4", new Uint8Array([9, 9]));
    const preview = await upload("preview", "image/jpeg", new Uint8Array([8]));

    await deliverApplied([{ messageType: "VIDEO", content: video, previewUrl: preview }]);

    expect(sentBody().content).toBe(`${MEDIA_BASE_URL}/${video}`);
    expect(sentBody().previewUrl).toBe(`${MEDIA_BASE_URL}/${preview}`);
  });

  test("an uploaded image reaches LINE as its public URL", async () => {
    const key = await upload("image", "image/png", new Uint8Array([1, 2, 3, 4, 5]));

    await deliverApplied([{ messageType: "IMAGE", content: key }]);

    expect(sentBody().content).toBe(`${MEDIA_BASE_URL}/${key}`);
    expect(sentBody().previewUrl).toBeNull();
  });

  test("the public URL does not depend on ENCRYPTION_KEY", async () => {
    const key = "org-a/00000000-0000-4000-8000-000000000001.mp4";
    const message = { messageType: "VIDEO", content: key, previewUrl: null, altText: null } as const;

    const resolved = await Effect.runPromise(resolveMedia(message, "org-a").pipe(Effect.provide(ConfigLive({ ...local.env, MEDIA_BASE_URL }))));

    expect(Option.getOrNull(resolved)?.content).toBe(`${MEDIA_BASE_URL}/${key}`);
  });
});

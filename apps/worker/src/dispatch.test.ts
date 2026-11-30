import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Layer, Redacted } from "effect";
import { openLocalWorkerEnv, type LocalWorkerEnv } from "./local-d1.ts";
import { Clock, Crypto, CryptoLive, LineClient, LineClientLive, type PushOutcome, type PushRequest } from "./services.ts";
import { exec, rows, type SqlParam } from "./test-support.ts";
import { makeQueueHandler, makeScheduledHandler } from "./worker.ts";

const ENCRYPTION_KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const MEDIA_BASE_URL = "https://media.test";
const TOKEN = "fake-line-token";
const NOW = 1_796_094_000_000;
const SECOND = 1000;
const MINUTE = 60_000;
const HOUR = 3_600_000;
const JOB = "00000000-0000-4000-8000-000000000001";

type Sent = { id: string; delaySeconds: number };
type Row = { id: string; status: string; queued_at: number | null; sent_at: number | null; attempt_count: number; last_error: string | null };

let local: LocalWorkerEnv;
let env: Env;
let now = NOW;
let batches: Sent[][] = [];
let failBatch = false;
let pushes: PushRequest[] = [];
let pushOutcome: () => Promise<PushOutcome> = async () => ({ _tag: "Accepted" });
let alerts: { jobId: string; organizationId: string }[] = [];

const fixedClock = Layer.succeed(Clock, { nowMs: Effect.sync(() => now) });
const fakeLine = Layer.succeed(LineClient, {
  push: (request) => {
    pushes.push(request);
    return Effect.promise(pushOutcome);
  },
  verifyToken: () => Effect.die(new Error("verifyToken is not used")),
  getProfile: () => Effect.die(new Error("getProfile is not used")),
});
const queue = makeQueueHandler(fakeLine, fixedClock, (alert) => void alerts.push(alert));
const cron = makeScheduledHandler(fixedClock);

beforeAll(async () => {
  local = await openLocalWorkerEnv();
  const dispatchQueue = {
    async sendBatch(messages: { body: { jobId: string }; delaySeconds?: number }[]): Promise<void> {
      if (failBatch) throw new Error("queue down");
      batches.push(messages.map((m) => ({ id: m.body.jobId, delaySeconds: m.delaySeconds ?? -1 })));
    },
  };
  // The fake stands in for the Queue binding; only sendBatch is used.
  env = { ...local.env, ENCRYPTION_KEY, MEDIA_BASE_URL, DISPATCH_QUEUE: dispatchQueue as unknown as Queue };
}, 30_000);

afterAll(async () => {
  await local.dispose();
});

const run = (sql: string, ...params: SqlParam[]) => exec(local.env.DB, sql, ...params);
const job = async (id = JOB) => (await rows<Row>(local.env.DB, "SELECT id, status, queued_at, sent_at, attempt_count, last_error FROM scheduled_jobs WHERE id = ?", id))[0]!;

async function encryptedToken(orgId: string): Promise<string> {
  const program = Effect.gen(function* () {
    const crypto = yield* Crypto;
    return yield* crypto.encrypt(Uint8Array.from(atob(ENCRYPTION_KEY), (c) => c.charCodeAt(0)), TOKEN, `25pmm:line_channel_token:${orgId}:v1`);
  });
  return Effect.runPromise(program.pipe(Effect.provide(CryptoLive)));
}

beforeEach(async () => {
  for (const table of ["scheduled_jobs", "user_protocols", "protocol_details", "protocols", "users", "organizations"]) await run(`DELETE FROM ${table}`);
  await run(
    "INSERT INTO organizations (id, name, line_channel_id, line_channel_secret, line_channel_token, key_version, created_at) VALUES ('org-a', 'A', 'chan-a', 'x', ?, 1, 1000)",
    await encryptedToken("org-a"),
  );
  await run("INSERT INTO users (id, organization_id, line_user_id, display_name, status, created_at) VALUES ('patient', 'org-a', 'U-patient', 'P', 'ACTIVE', 1000)");
  await run("INSERT INTO protocols (id, organization_id, name, condition, expiry_days, created_at) VALUES ('proto', 'org-a', 'N', 'C', 5, 1000)");
  await run(
    "INSERT INTO protocol_details (id, protocol_id, \"order\", message_type, content, repeat_type, send_time, repeat_until) VALUES ('detail', 'proto', 1, 'TEXT', 'live text', 'DAILY', '09:00', 'PROTOCOL_EXPIRY')",
  );
  await run("INSERT INTO user_protocols (id, user_id, protocol_id, applied_at, expires_at, status) VALUES ('app', 'patient', 'proto', 1000, ?, 'ACTIVE')", NOW + 10 * HOUR);
  now = NOW;
  batches = [];
  failBatch = false;
  pushes = [];
  pushOutcome = async () => ({ _tag: "Accepted" });
  alerts = [];
});

type Seed = { id?: string; status?: string; scheduledAt?: number; queuedAt?: number | null; lastError?: string | null; type?: string; content?: string; preview?: string | null; alt?: string | null };

async function seedJob(over: Seed = {}): Promise<string> {
  const id = over.id ?? JOB;
  await run(
    "INSERT INTO scheduled_jobs (id, user_protocol_id, detail_id, message_type, content, preview_url, alt_text, status, scheduled_at, queued_at, last_error) VALUES (?, 'app', 'detail', ?, ?, ?, ?, ?, ?, ?, ?)",
    id,
    over.type ?? "TEXT",
    over.content ?? "snapshot text",
    over.preview ?? null,
    over.alt ?? null,
    over.status ?? "QUEUED",
    over.scheduledAt ?? NOW,
    over.queuedAt ?? null,
    over.lastError ?? null,
  );
  return id;
}

const tick = () => cron({} as ScheduledController, env);

type Delivered = { acked: number; retried: { delaySeconds: number | undefined }[] };

async function deliver(body: unknown, attempts = 1): Promise<Delivered> {
  const result: Delivered = { acked: 0, retried: [] };
  const message = {
    id: "m",
    timestamp: new Date(0),
    attempts,
    body,
    ack: () => void (result.acked += 1),
    retry: (options?: { delaySeconds?: number }) => void result.retried.push({ delaySeconds: options?.delaySeconds }),
  };
  const batch = { queue: "25pmm-dispatch", messages: [message], ackAll: () => {}, retryAll: () => {} };
  await queue(batch as unknown as MessageBatch, env);
  return result;
}

const dead = async (body: unknown): Promise<Delivered> => {
  const result: Delivered = { acked: 0, retried: [] };
  const message = { id: "m", timestamp: new Date(0), attempts: 1, body, ack: () => void (result.acked += 1), retry: () => void result.retried.push({ delaySeconds: undefined }) };
  await queue({ queue: "25pmm-dlq", messages: [message], ackAll: () => {}, retryAll: () => {} } as unknown as MessageBatch, env);
  return result;
};

describe("cron claim", () => {
  test("claims a due pending job as QUEUED with queued_at and sends it with its delay", async () => {
    await seedJob({ status: "PENDING", scheduledAt: NOW + 30_500, lastError: "sending" });
    await tick();
    expect(await job()).toMatchObject({ status: "QUEUED", queued_at: NOW, sent_at: null, last_error: null });
    expect(batches).toEqual([[{ id: JOB, delaySeconds: 31 }]]);
  });

  test("an overdue job gets delaySeconds 0", async () => {
    await seedJob({ status: "PENDING", scheduledAt: NOW - 5 * MINUTE });
    await tick();
    expect(batches).toEqual([[{ id: JOB, delaySeconds: 0 }]]);
  });

  test("the window is inclusive at now + 120 s and excludes 121 s", async () => {
    await seedJob({ id: "in", status: "PENDING", scheduledAt: NOW + 120 * SECOND });
    await seedJob({ id: "out", status: "PENDING", scheduledAt: NOW + 121 * SECOND });
    await tick();
    expect((await job("in")).status).toBe("QUEUED");
    expect((await job("out")).status).toBe("PENDING");
    expect(batches).toEqual([[{ id: "in", delaySeconds: 120 }]]);
  });

  test("claims at most 100 earliest jobs and leaves the rest pending", async () => {
    for (let i = 0; i < 105; i += 1) await seedJob({ id: `j${String(i).padStart(3, "0")}`, status: "PENDING", scheduledAt: NOW - 1000 + i });
    await tick();
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(100);
    expect(batches[0]!.map((m) => m.id)).toEqual(Array.from({ length: 100 }, (_, i) => `j${String(i).padStart(3, "0")}`));
    const pending = await rows<{ n: number }>(local.env.DB, "SELECT COUNT(*) AS n FROM scheduled_jobs WHERE status = 'PENDING'");
    expect(pending[0]!.n).toBe(5);
  });

  test("a second cron run does not claim the same job again", async () => {
    await seedJob({ status: "PENDING" });
    await tick();
    await tick();
    expect(batches).toHaveLength(1);
  });
});

describe("cron sweep and completion", () => {
  test("a job queued over 30 minutes ago returns to PENDING with queued_at cleared; a younger one stays", async () => {
    await seedJob({ id: "old", queuedAt: NOW - 30 * MINUTE - 1, scheduledAt: NOW + HOUR });
    await seedJob({ id: "edge", queuedAt: NOW - 30 * MINUTE, scheduledAt: NOW + HOUR });
    await seedJob({ id: "young", queuedAt: NOW - 29 * MINUTE, scheduledAt: NOW + HOUR });
    await tick();
    expect(await job("old")).toMatchObject({ status: "PENDING", queued_at: null });
    expect((await job("edge")).status).toBe("QUEUED");
    expect((await job("young")).status).toBe("QUEUED");
  });

  test("claim runs before the sweep: a stale due job is returned to PENDING first and claimed on the next tick", async () => {
    // Sweeping first would let the same tick claim it, and the stale queue message would be a duplicate.
    await seedJob({ queuedAt: NOW - 30 * MINUTE - 1, scheduledAt: NOW });
    await tick();
    expect(await job()).toMatchObject({ status: "PENDING", queued_at: null });
    expect(batches).toEqual([]);
    await tick();
    expect(await job()).toMatchObject({ status: "QUEUED", queued_at: NOW });
    expect(batches).toEqual([[{ id: JOB, delaySeconds: 0 }]]);
  });

  test("the cron completes applications past their expiry", async () => {
    await run("UPDATE user_protocols SET expires_at = ?", NOW - 1);
    await tick();
    const [app] = await rows<{ status: string }>(local.env.DB, "SELECT status FROM user_protocols");
    expect(app!.status).toBe("COMPLETED");
  });

  test("a failing sendBatch still sweeps and completes, then rejects", async () => {
    await seedJob({ id: "claim", status: "PENDING" });
    await seedJob({ id: "old", queuedAt: NOW - HOUR, scheduledAt: NOW + HOUR });
    await run("UPDATE user_protocols SET expires_at = ?", NOW - 1);
    failBatch = true;
    await expect(tick()).rejects.toBeDefined();
    expect((await job("claim")).status).toBe("QUEUED");
    expect((await job("old")).status).toBe("PENDING");
    const [app] = await rows<{ status: string }>(local.env.DB, "SELECT status FROM user_protocols");
    expect(app!.status).toBe("COMPLETED");
  });
});

describe("consumer", () => {
  test("sends the snapshot, with the job id as retry key, and stores SENT", async () => {
    await seedJob({ content: "snapshot text" });
    await run("UPDATE protocol_details SET content = 'edited after apply'");
    const result = await deliver({ jobId: JOB });
    expect(result).toEqual({ acked: 1, retried: [] });
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.retryKey).toBe(JOB);
    expect(pushes[0]!.lineUserId).toBe("U-patient");
    expect(Redacted.value(pushes[0]!.token)).toBe(TOKEN);
    expect(pushes[0]!.message).toEqual({ messageType: "TEXT", content: "snapshot text", previewUrl: null, altText: null });
    expect(await job()).toMatchObject({ status: "SENT", sent_at: NOW, last_error: null, attempt_count: 1 });
  });

  test("malformed bodies are acked without touching anything", async () => {
    await seedJob();
    for (const body of [null, "x", { jobId: 5 }, {}, { jobId: JOB, extra: 1 }]) expect(await deliver(body)).toEqual({ acked: 1, retried: [] });
    expect(pushes).toHaveLength(0);
    expect((await job()).status).toBe("QUEUED");
  });

  const skipCases: [string, () => Promise<void>, string][] = [
    ["patient not active", () => run("UPDATE users SET status = 'BLOCKED'"), "patient not active"],
    ["application not active", () => run("UPDATE user_protocols SET status = 'COMPLETED'"), "application not active"],
    ["expiry shortened", () => run("UPDATE user_protocols SET expires_at = ?", NOW), "expiry shortened"],
    ["cancelled", () => run("UPDATE user_protocols SET status = 'CANCELLED'"), "cancelled"],
  ];
  for (const [name, change, reason] of skipCases) {
    test(`skips with "${name}" and calls no LINE`, async () => {
      await seedJob();
      await change();
      expect(await deliver({ jobId: JOB })).toEqual({ acked: 1, retried: [] });
      expect(pushes).toHaveLength(0);
      expect(await job()).toMatchObject({ status: "SKIPPED", last_error: reason, sent_at: null });
    });
  }

  test("a blocked patient with a cancelled application is reported as patient not active", async () => {
    await seedJob();
    await run("UPDATE users SET status = 'BLOCKED'");
    await run("UPDATE user_protocols SET status = 'CANCELLED'");
    await deliver({ jobId: JOB });
    expect((await job()).last_error).toBe("patient not active");
  });

  for (const status of ["PENDING", "SENT", "FAILED", "SKIPPED"]) {
    test(`a ${status} job is acked and left unchanged`, async () => {
      await seedJob({ status, lastError: status === "PENDING" ? null : "kept" });
      const before = await job();
      expect(await deliver({ jobId: JOB })).toEqual({ acked: 1, retried: [] });
      expect(await job()).toEqual(before);
      expect(pushes).toHaveLength(0);
    });
  }

  test("a missing job is acked", async () => {
    expect(await deliver({ jobId: "nope" })).toEqual({ acked: 1, retried: [] });
  });

  test("a leased job is acked and left unchanged even when its patient is blocked", async () => {
    await seedJob({ lastError: "sending" });
    await run("UPDATE users SET status = 'BLOCKED'");
    expect(await deliver({ jobId: JOB })).toEqual({ acked: 1, retried: [] });
    expect(await job()).toMatchObject({ status: "QUEUED", last_error: "sending" });
    expect(pushes).toHaveLength(0);
  });

  test("two sequential deliveries call LINE once", async () => {
    await seedJob();
    await deliver({ jobId: JOB });
    await deliver({ jobId: JOB });
    expect(pushes).toHaveLength(1);
  });

  test("two concurrent deliveries call LINE once", async () => {
    await seedJob();
    pushOutcome = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { _tag: "Accepted" };
    };
    await Promise.all([deliver({ jobId: JOB }), deliver({ jobId: JOB })]);
    expect(pushes).toHaveLength(1);
    expect((await job()).status).toBe("SENT");
  });

  test("429 and 5xx keep the job QUEUED, release the lease and retry with a growing delay", async () => {
    await seedJob();
    pushOutcome = async () => ({ _tag: "Retryable", reason: "line 429" });
    const first = await deliver({ jobId: JOB }, 1);
    expect(first).toEqual({ acked: 0, retried: [{ delaySeconds: 30 }] });
    expect(await job()).toMatchObject({ status: "QUEUED", last_error: "line 429", attempt_count: 1 });
    pushOutcome = async () => ({ _tag: "Retryable", reason: "line 503" });
    const second = await deliver({ jobId: JOB }, 2);
    expect(second).toEqual({ acked: 0, retried: [{ delaySeconds: 60 }] });
    expect(await job()).toMatchObject({ status: "QUEUED", last_error: "line 503", attempt_count: 2 });
    expect(pushes).toHaveLength(2);
  });

  test("the retry delay is capped at 12 hours", async () => {
    await seedJob();
    pushOutcome = async () => ({ _tag: "Retryable", reason: "line unreachable" });
    expect((await deliver({ jobId: JOB }, 30)).retried).toEqual([{ delaySeconds: 43200 }]);
  });

  test("a retried job later sends and ends SENT", async () => {
    await seedJob();
    pushOutcome = async () => ({ _tag: "Retryable", reason: "line unreachable" });
    await deliver({ jobId: JOB }, 1);
    pushOutcome = async () => ({ _tag: "Accepted" });
    await deliver({ jobId: JOB }, 2);
    expect(await job()).toMatchObject({ status: "SENT", last_error: null, attempt_count: 2 });
  });

  test("409 from LINE fails the job without retry", async () => {
    await seedJob();
    const fetched = LineClientLive(async () => new Response("{}", { status: 409 }));
    const direct = makeQueueHandler(fetched, fixedClock, () => {});
    let acked = 0;
    let retried = 0;
    const message = { id: "m", timestamp: new Date(0), attempts: 1, body: { jobId: JOB }, ack: () => { acked += 1; }, retry: () => { retried += 1; } };
    await direct({ queue: "25pmm-dispatch", messages: [message], ackAll: () => {}, retryAll: () => {} } as unknown as MessageBatch, env);
    expect(await job()).toMatchObject({ status: "FAILED", last_error: "line 409", sent_at: null });
    expect({ acked, retried }).toEqual({ acked: 1, retried: 0 });
  });

  test("another 4xx fails the job once with a short error and no retry", async () => {
    await seedJob();
    pushOutcome = async () => ({ _tag: "Rejected", status: 400 });
    expect(await deliver({ jobId: JOB })).toEqual({ acked: 1, retried: [] });
    expect(await job()).toMatchObject({ status: "FAILED", last_error: "line 400", sent_at: null });
    await deliver({ jobId: JOB });
    expect(pushes).toHaveLength(1);
  });

  test("FLEX content that is not JSON fails the job without calling LINE", async () => {
    await seedJob({ type: "FLEX", content: "{not json", alt: "alt" });
    expect(await deliver({ jobId: JOB })).toEqual({ acked: 1, retried: [] });
    expect(pushes).toHaveLength(0);
    const failed = await job();
    expect(failed.status).toBe("FAILED");
    expect(failed.last_error).not.toContain("not json");
  });

  test("an unexpected error retries with backoff and frees the lease", async () => {
    await seedJob();
    await run("UPDATE organizations SET line_channel_token = 'garbage'");
    expect(await deliver({ jobId: JOB }, 2)).toEqual({ acked: 0, retried: [{ delaySeconds: 60 }] });
    expect(await job()).toMatchObject({ status: "QUEUED" });
    expect((await job()).last_error).not.toBe("sending");
    expect(pushes).toHaveLength(0);
  });
});

describe("media references", () => {
  const OWN = "org-a/00000000-0000-4000-8000-0000000000aa.png";
  const withMediaBaseUrl = async <T>(value: string | undefined, act: () => Promise<T>): Promise<T> => {
    const kept = env;
    env = { ...local.env, ENCRYPTION_KEY, DISPATCH_QUEUE: kept.DISPATCH_QUEUE, ...(value === undefined ? {} : { MEDIA_BASE_URL: value }) };
    try {
      return await act();
    } finally {
      env = kept;
    }
  };

  test("a legacy https URL goes to LINE unchanged, and so do TEXT and FLEX, without MEDIA_BASE_URL", async () => {
    await seedJob({ id: "image", type: "IMAGE", content: "https://legacy.test/a.png" });
    await seedJob({ id: "video", type: "VIDEO", content: "https://legacy.test/v.mp4", preview: "https://legacy.test/p.jpg" });
    await seedJob({ id: "text" });
    await seedJob({ id: "flex", type: "FLEX", content: "{}" });
    await withMediaBaseUrl(undefined, async () => {
      for (const id of ["image", "video", "text", "flex"]) await deliver({ jobId: id });
    });
    expect(pushes.map((p) => [p.message.content, p.message.previewUrl])).toEqual([
      ["https://legacy.test/a.png", null],
      ["https://legacy.test/v.mp4", "https://legacy.test/p.jpg"],
      ["snapshot text", null],
      ["{}", null],
    ]);
    expect((await job("image")).status).toBe("SENT");
  });

  test("an upload key of the clinic becomes exactly the public URL under MEDIA_BASE_URL", async () => {
    await seedJob({ type: "IMAGE", content: OWN });
    await deliver({ jobId: JOB });
    expect(pushes[0]!.message.content).toBe(`${MEDIA_BASE_URL}/${OWN}`);
  });

  test("a video preview that is an upload key becomes exactly the public URL", async () => {
    await seedJob({ type: "VIDEO", content: "https://legacy.test/v.mp4", preview: OWN });
    await deliver({ jobId: JOB });
    expect(pushes[0]!.message.previewUrl).toBe(`${MEDIA_BASE_URL}/${OWN}`);
  });

  test("a redelivery of the same job sends the same URL under the same retry key", async () => {
    await seedJob({ type: "IMAGE", content: OWN });
    await deliver({ jobId: JOB });
    now += 5 * MINUTE;
    await run("UPDATE scheduled_jobs SET status = 'QUEUED', last_error = NULL");
    await deliver({ jobId: JOB });
    expect(pushes).toHaveLength(2);
    expect(pushes[1]!.message).toEqual(pushes[0]!.message);
    expect(pushes[1]!.retryKey).toBe(pushes[0]!.retryKey);
  });

  test.each([
    ["another clinic's key", "org-b/00000000-0000-4000-8000-0000000000aa.png"],
    ["a plain http URL", "http://legacy.test/a.png"],
    ["text that is no reference", "not a url"],
  ])("fails the job without sending when the content is %s", async (_name, content) => {
    await seedJob({ type: "IMAGE", content });
    expect(await deliver({ jobId: JOB })).toEqual({ acked: 1, retried: [] });
    expect(await job()).toMatchObject({ status: "FAILED", last_error: "invalid media reference" });
    expect(pushes).toHaveLength(0);
  });

  test("fails the job when only the video preview is not a valid reference", async () => {
    await seedJob({ type: "VIDEO", content: "https://legacy.test/v.mp4", preview: "org-b/00000000-0000-4000-8000-0000000000aa.png" });
    await deliver({ jobId: JOB });
    expect(await job()).toMatchObject({ status: "FAILED", last_error: "invalid media reference" });
    expect(pushes).toHaveLength(0);
  });

  test.each([
    ["unset", undefined],
    ["has a path", "https://media.test/sub"],
    ["has a trailing slash", "https://media.test/"],
    ["is not https", "http://media.test"],
    ["has userinfo", "https://user@media.test"],
  ])("retries then dead-letters instead of sending a raw key when MEDIA_BASE_URL %s", async (_name, value) => {
    await seedJob({ type: "IMAGE", content: OWN });
    const delivered = await withMediaBaseUrl(value, () => deliver({ jobId: JOB }));
    expect(delivered.acked).toBe(0);
    expect(delivered.retried).toHaveLength(1);
    expect(pushes).toHaveLength(0);
    expect((await job()).status).toBe("QUEUED");

    await dead({ jobId: JOB });
    expect((await job()).status).toBe("FAILED");
  });
});

describe("dead letters", () => {
  test("a dead-lettered QUEUED job becomes FAILED and raises one alert with job id and org id only", async () => {
    await seedJob({ lastError: null });
    expect(await dead({ jobId: JOB })).toEqual({ acked: 1, retried: [] });
    expect(await job()).toMatchObject({ status: "FAILED" });
    expect((await job()).last_error).toBeTruthy();
    expect(alerts).toEqual([{ jobId: JOB, organizationId: "org-a" }]);
  });

  test("an existing last_error is kept", async () => {
    await seedJob({ lastError: "line 503" });
    await dead({ jobId: JOB });
    expect((await job()).last_error).toBe("line 503");
  });

  test("a leased job is left unchanged with no alert", async () => {
    await seedJob({ lastError: "sending" });
    await dead({ jobId: JOB });
    expect(await job()).toMatchObject({ status: "QUEUED", last_error: "sending" });
    expect(alerts).toEqual([]);
  });

  test("a non-QUEUED job is left unchanged with no alert", async () => {
    await seedJob({ status: "SENT", lastError: null });
    await dead({ jobId: JOB });
    expect((await job()).status).toBe("SENT");
    expect(alerts).toEqual([]);
  });

  test("a dead letter from the events queue is acked and ignored", async () => {
    await seedJob();
    expect(await dead({ organizationId: "org-a", lineEventId: "e1" })).toEqual({ acked: 1, retried: [] });
    expect((await job()).status).toBe("QUEUED");
    expect(alerts).toEqual([]);
  });
});

describe("LineClientLive.push", () => {
  type Call = { url: string; init: RequestInit };
  const pushWith = async (message: PushRequest["message"], respond: () => Response | Promise<Response>) => {
    const calls: Call[] = [];
    const client = await Effect.runPromise(Effect.map(LineClient, (c) => c).pipe(Effect.provide(LineClientLive(async (url, init) => {
      calls.push({ url: String(url), init: init ?? {} });
      return respond();
    }))));
    const outcome = await Effect.runPromise(client.push({ token: Redacted.make("tok"), lineUserId: "U1", retryKey: JOB, message }));
    return { calls, outcome };
  };
  const text = { messageType: "TEXT", content: "hi", previewUrl: null, altText: null } as const;

  test("posts to the push endpoint with auth, retry key and the mapped body", async () => {
    const { calls, outcome } = await pushWith(text, () => new Response("{}", { status: 200 }));
    expect(outcome).toEqual({ _tag: "Accepted" });
    expect(calls[0]!.url).toBe("https://api.line.me/v2/bot/message/push");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.headers).toEqual({ authorization: "Bearer tok", "content-type": "application/json", "x-line-retry-key": JOB });
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ to: "U1", messages: [{ type: "text", text: "hi" }] });
  });

  test("maps IMAGE, VIDEO and FLEX from the snapshot", async () => {
    const body = async (message: PushRequest["message"]) => JSON.parse((await pushWith(message, () => new Response("{}"))).calls[0]!.init.body as string).messages[0];
    expect(await body({ messageType: "IMAGE", content: "https://m.test/a.png", previewUrl: null, altText: null })).toEqual({ type: "image", originalContentUrl: "https://m.test/a.png", previewImageUrl: "https://m.test/a.png" });
    expect(await body({ messageType: "VIDEO", content: "https://m.test/v.mp4", previewUrl: "https://m.test/p.png", altText: null })).toEqual({ type: "video", originalContentUrl: "https://m.test/v.mp4", previewImageUrl: "https://m.test/p.png" });
    expect(await body({ messageType: "FLEX", content: '{"type":"bubble"}', previewUrl: null, altText: "alt" })).toEqual({ type: "flex", altText: "alt", contents: { type: "bubble" } });
  });

  test("classifies statuses and network failures", async () => {
    const status = async (code: number) => (await pushWith(text, () => new Response("{}", { status: code }))).outcome;
    expect(await status(409)).toEqual({ _tag: "Rejected", status: 409 });
    expect(await status(429)).toEqual({ _tag: "Retryable", reason: "line 429" });
    expect(await status(502)).toEqual({ _tag: "Retryable", reason: "line 502" });
    expect(await status(400)).toEqual({ _tag: "Rejected", status: 400 });
    expect(await status(401)).toEqual({ _tag: "Rejected", status: 401 });
    const failed = await pushWith(text, () => Promise.reject(new TypeError("network")));
    expect(failed.outcome).toEqual({ _tag: "Retryable", reason: "line unreachable" });
  });
});

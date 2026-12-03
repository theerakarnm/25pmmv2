import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { Effect, Layer, Option, Redacted } from "effect";
import { LineUnavailable } from "./errors.ts";
import { openLocalWorkerEnv, type LocalWorkerEnv } from "./local-d1.ts";
import { LineClient, type LineProfile } from "./services.ts";
import { makeHandler, makeQueueHandler } from "./worker.ts";

const ENCRYPTION_KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const BOOTSTRAP_TOKEN = "fake-bootstrap-token";
const SECRET = "fake-secret";
const TOKEN = "fake-token";

type ProfileOutcome = { kind: "found"; profile: LineProfile } | { kind: "refused" } | { kind: "unavailable" };

let outcomes = new Map<string, ProfileOutcome>();
let profileTokens: string[] = [];

const fakeLine = Layer.succeed(LineClient, {
  push: () => Effect.die(new Error("push is not used")),
  verifyToken: () => Effect.die(new Error("verifyToken is not used")),
  getProfile: (token, lineUserId) => {
    profileTokens.push(Redacted.value(token));
    const outcome = outcomes.get(lineUserId) ?? { kind: "refused" };
    if (outcome.kind === "unavailable") return Effect.fail(new LineUnavailable());
    return Effect.succeed(outcome.kind === "found" ? Option.some(outcome.profile) : Option.none());
  },
});

let local: LocalWorkerEnv;
let handler: (request: Request) => Promise<Response>;
let queue: (batch: MessageBatch, env: Env) => Promise<void>;
let env: Env;

// Local D1 setup takes about 2s and has exceeded the 5s default under load.
beforeAll(async () => {
  local = await openLocalWorkerEnv();
  const events = { sendBatch: async () => {} };
  // The fake stands in for the Queue binding; the webhook only stores here and the tests drive the consumer by hand.
  env = { ...local.env, ENCRYPTION_KEY, SUPERADMIN_BOOTSTRAP_TOKEN: BOOTSTRAP_TOKEN, EVENTS_QUEUE: events as unknown as Queue };
  handler = makeHandler(env);
  queue = makeQueueHandler(fakeLine);
}, 30_000);

afterAll(async () => {
  await local.dispose();
});

async function exec(sql: string, ...params: (string | number | null)[]): Promise<void> {
  await local.env.DB.prepare(sql).bind(...params).run();
}

async function all<T>(sql: string, ...params: (string | number | null)[]): Promise<T[]> {
  return (await local.env.DB.prepare(sql).bind(...params).all<T>()).results;
}

async function createClinic(channelId: string, botUserId: string): Promise<string> {
  const response = await handler(
    new Request("https://api.test/organizations", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${BOOTSTRAP_TOKEN}` },
      body: JSON.stringify({ name: channelId, lineChannelId: channelId, lineChannelSecret: SECRET, lineChannelToken: TOKEN, timezone: "Asia/Bangkok" }),
    }),
  );
  const { id } = (await response.json()) as { id: string };
  await exec("UPDATE organizations SET line_bot_user_id = ? WHERE id = ?", botUserId, id);
  return id;
}

/** Stores events through the real webhook, so rows are shaped exactly as production writes them. */
async function receive(botUserId: string, events: { id: string; type: "follow" | "unfollow"; userId: string; at: number }[]): Promise<void> {
  const body = JSON.stringify({
    destination: botUserId,
    events: events.map((e) => ({ type: e.type, webhookEventId: e.id, timestamp: e.at, source: { type: "user", userId: e.userId } })),
  });
  const signature = createHmac("sha256", SECRET).update(body).digest("base64");
  const response = await handler(new Request("https://api.test/line/webhook", { method: "POST", headers: { "x-line-signature": signature }, body }));
  expect(response.status).toBe(200);
}

type Delivered = { acked: number; retried: number; retriedAll: boolean };

async function runQueue(name: string, bodies: unknown[]): Promise<Delivered> {
  const result: Delivered = { acked: 0, retried: 0, retriedAll: false };
  const messages = bodies.map((body, index) => ({
    id: String(index),
    timestamp: new Date(0),
    attempts: 1,
    body,
    ack: () => void (result.acked += 1),
    retry: () => void (result.retried += 1),
  }));
  const batch = { queue: name, messages, ackAll: () => {}, retryAll: () => void (result.retriedAll = true) };
  await queue(batch as unknown as MessageBatch, env);
  return result;
}

const consume = (organizationId: string, ...lineEventIds: string[]) =>
  runQueue("25pmm-events", lineEventIds.map((lineEventId) => ({ organizationId, lineEventId })));

type PatientRow = { organization_id: string; line_user_id: string; display_name: string; picture_url: string | null; custom_name: string | null; status: string };

const patients = () =>
  all<PatientRow>("SELECT organization_id, line_user_id, display_name, picture_url, custom_name, status FROM users ORDER BY organization_id, line_user_id");

const processedAt = async (eventId: string) => (await all<{ processed_at: number | null }>("SELECT processed_at FROM webhook_events WHERE line_event_id = ?", eventId))[0]?.processed_at;

const found = (displayName: string, pictureUrl: string | null = null): ProfileOutcome => ({ kind: "found", profile: { displayName, pictureUrl } });

let orgA: string;
let orgB: string;

beforeEach(async () => {
  for (const table of ["scheduled_jobs", "user_protocols", "protocol_details", "protocols", "webhook_events", "users", "organizations"]) await exec(`DELETE FROM ${table}`);
  outcomes = new Map([["U-1", found("Somchai", "https://pic.test/1.jpg")]]);
  profileTokens = [];
  orgA = await createClinic("chan-a", "U-bot-a");
  orgB = await createClinic("chan-b", "U-bot-b");
});

describe("follow", () => {
  test("creates one active patient with the LINE profile, using the clinic's decrypted token, and acks", async () => {
    await receive("U-bot-a", [{ id: "e1", type: "follow", userId: "U-1", at: 100 }]);

    const delivered = await consume(orgA, "e1");

    expect(delivered).toEqual({ acked: 1, retried: 0, retriedAll: false });
    expect(await patients()).toEqual([
      { organization_id: orgA, line_user_id: "U-1", display_name: "Somchai", picture_url: "https://pic.test/1.jpg", custom_name: null, status: "ACTIVE" },
    ]);
    expect(profileTokens).toEqual([TOKEN]);
    expect(await processedAt("e1")).not.toBeNull();
  });

  test("following again reactivates a blocked patient, refreshes the profile and keeps the real name", async () => {
    await receive("U-bot-a", [{ id: "e1", type: "follow", userId: "U-1", at: 100 }]);
    await consume(orgA, "e1");
    await exec("UPDATE users SET custom_name = 'Khun Somchai', status = 'BLOCKED'");
    outcomes.set("U-1", found("Somchai New", null));
    await receive("U-bot-a", [{ id: "e2", type: "follow", userId: "U-1", at: 200 }]);

    await consume(orgA, "e2");

    expect(await patients()).toEqual([
      { organization_id: orgA, line_user_id: "U-1", display_name: "Somchai New", picture_url: null, custom_name: "Khun Somchai", status: "ACTIVE" },
    ]);
  });

  test("when LINE refuses the profile a new patient gets an empty name and an existing one keeps its profile; both ack", async () => {
    outcomes.set("U-2", { kind: "refused" });
    await receive("U-bot-a", [
      { id: "e1", type: "follow", userId: "U-2", at: 100 },
      { id: "e2", type: "follow", userId: "U-1", at: 100 },
      { id: "e3", type: "follow", userId: "U-1", at: 200 },
    ]);
    await consume(orgA, "e2");
    outcomes.set("U-1", { kind: "refused" });

    const delivered = await consume(orgA, "e1", "e3");

    expect(delivered.acked).toBe(2);
    expect(await patients()).toEqual([
      { organization_id: orgA, line_user_id: "U-1", display_name: "Somchai", picture_url: "https://pic.test/1.jpg", custom_name: null, status: "ACTIVE" },
      { organization_id: orgA, line_user_id: "U-2", display_name: "", picture_url: null, custom_name: null, status: "ACTIVE" },
    ]);
  });

  test("when LINE is unavailable the message is retried and nothing is written", async () => {
    outcomes.set("U-1", { kind: "unavailable" });
    await receive("U-bot-a", [{ id: "e1", type: "follow", userId: "U-1", at: 100 }]);

    const delivered = await consume(orgA, "e1");

    expect(delivered).toEqual({ acked: 0, retried: 1, retriedAll: false });
    expect(await patients()).toEqual([]);
    expect(await processedAt("e1")).toBeNull();
  });

  test("the same LINE user in two clinics is two patients", async () => {
    await receive("U-bot-a", [{ id: "e1", type: "follow", userId: "U-1", at: 100 }]);
    await receive("U-bot-b", [{ id: "e1", type: "follow", userId: "U-1", at: 100 }]);

    await consume(orgA, "e1");
    await consume(orgB, "e1");

    expect((await patients()).map((patient) => patient.organization_id)).toEqual([orgA, orgB].sort());
  });
});

describe("redelivery and bad messages", () => {
  test("a message for an already processed event is acked and changes nothing", async () => {
    await receive("U-bot-a", [{ id: "e1", type: "follow", userId: "U-1", at: 100 }]);
    await consume(orgA, "e1");
    await exec("UPDATE users SET status = 'BLOCKED'");

    const delivered = await consume(orgA, "e1");

    expect(delivered).toEqual({ acked: 1, retried: 0, retriedAll: false });
    expect((await patients()).map((patient) => patient.status)).toEqual(["BLOCKED"]);
  });

  test("a message whose row is missing, or that belongs to another clinic, is acked and writes nothing", async () => {
    await receive("U-bot-a", [{ id: "e1", type: "follow", userId: "U-1", at: 100 }]);

    const delivered = await consume(orgB, "e1", "nope");

    expect(delivered).toEqual({ acked: 2, retried: 0, retriedAll: false });
    expect(await patients()).toEqual([]);
  });

  test("a malformed message body is retried", async () => {
    const delivered = await runQueue("25pmm-events", [{ organizationId: 5 }, "text"]);

    expect(delivered).toEqual({ acked: 0, retried: 2, retriedAll: false });
  });
});

describe("unfollow", () => {
  async function seedJob(userId: string, jobId: string, status: string): Promise<void> {
    const protocolId = `p-${jobId}`;
    await exec("INSERT INTO protocols (id, organization_id, name, condition, expiry_days, created_at) VALUES (?, ?, 'p', 'c', 30, 1)", protocolId, orgA);
    await exec(
      "INSERT INTO protocol_details (id, protocol_id, \"order\", message_type, content, repeat_type, send_time, repeat_until) VALUES (?, ?, 1, 'TEXT', 'x', 'DAILY', '09:00', 'PROTOCOL_EXPIRY')",
      `d-${jobId}`,
      protocolId,
    );
    await exec("INSERT INTO user_protocols (id, user_id, protocol_id, applied_at, expires_at, status) VALUES (?, ?, ?, 1, 2, 'ACTIVE')", `up-${jobId}`, userId, protocolId);
    await exec(
      "INSERT INTO scheduled_jobs (id, user_protocol_id, detail_id, message_type, content, status, scheduled_at) VALUES (?, ?, ?, 'TEXT', 'x', ?, 5)",
      jobId,
      `up-${jobId}`,
      `d-${jobId}`,
      status,
    );
  }

  const jobStatuses = async () => Object.fromEntries((await all<{ id: string; status: string }>("SELECT id, status FROM scheduled_jobs")).map((job) => [job.id, job.status]));

  test("blocks the patient and skips only that patient's pending jobs", async () => {
    outcomes.set("U-2", found("Other"));
    await receive("U-bot-a", [
      { id: "f1", type: "follow", userId: "U-1", at: 100 },
      { id: "f2", type: "follow", userId: "U-2", at: 100 },
      { id: "u1", type: "unfollow", userId: "U-1", at: 200 },
    ]);
    await consume(orgA, "f1", "f2");
    const ids = Object.fromEntries((await all<{ id: string; line_user_id: string }>("SELECT id, line_user_id FROM users")).map((row) => [row.line_user_id, row.id]));
    for (const [jobId, status] of [["j-pending", "PENDING"], ["j-queued", "QUEUED"], ["j-sent", "SENT"], ["j-failed", "FAILED"]] as const) await seedJob(ids["U-1"] ?? "", jobId, status);
    await seedJob(ids["U-2"] ?? "", "j-other", "PENDING");

    await consume(orgA, "u1");

    expect(await jobStatuses()).toEqual({ "j-pending": "SKIPPED", "j-queued": "QUEUED", "j-sent": "SENT", "j-failed": "FAILED", "j-other": "PENDING" });
    expect((await patients()).map((patient) => [patient.line_user_id, patient.status])).toEqual([["U-1", "BLOCKED"], ["U-2", "ACTIVE"]]);
  });
});

describe("events processed out of order", () => {
  const stateAfter = async (events: { id: string; type: "follow" | "unfollow"; at: number }[], order: string[]) => {
    await receive("U-bot-a", events.map((event) => ({ ...event, userId: "U-1" })));
    await consume(orgA, ...order);
    return (await patients()).map((patient) => patient.status);
  };

  test("an older follow processed after a newer unfollow leaves the patient blocked, in one row", async () => {
    const events = [{ id: "f", type: "follow" as const, at: 100 }, { id: "u", type: "unfollow" as const, at: 200 }];

    expect(await stateAfter(events, ["u", "f"])).toEqual(["BLOCKED"]);
  });

  test("a follow older than an unfollow that is already applied does not reactivate an existing patient", async () => {
    const events = [
      { id: "f1", type: "follow" as const, at: 100 },
      { id: "u", type: "unfollow" as const, at: 200 },
      { id: "f2", type: "follow" as const, at: 150 },
    ];

    expect(await stateAfter(events, ["f1", "u", "f2"])).toEqual(["BLOCKED"]);
  });

  test("an older unfollow processed after a newer follow leaves the patient active", async () => {
    const events = [{ id: "u", type: "unfollow" as const, at: 100 }, { id: "f", type: "follow" as const, at: 200 }];

    expect(await stateAfter(events, ["f", "u"])).toEqual(["ACTIVE"]);
  });

  test("an unfollow and a follow with the same time end blocked in either order", async () => {
    const events = [{ id: "f", type: "follow" as const, at: 100 }, { id: "u", type: "unfollow" as const, at: 100 }];
    expect(await stateAfter(events, ["f", "u"])).toEqual(["BLOCKED"]);

    await exec("DELETE FROM users");
    await exec("UPDATE webhook_events SET processed_at = NULL");
    expect(await stateAfter([], ["u", "f"])).toEqual(["BLOCKED"]);
  });
});

describe("queue routing", () => {
  test("a dispatch message for an unknown job is acked", async () => {
    const delivered = await runQueue("25pmm-dispatch", [{ jobId: "j1" }]);

    expect(delivered).toEqual({ acked: 1, retried: 0, retriedAll: false });
  });

  test("the dead-letter queue acks a body it does not handle, and an unknown queue is retried", async () => {
    expect(await runQueue("25pmm-dlq", [{}])).toEqual({ acked: 1, retried: 0, retriedAll: false });
    expect(await runQueue("25pmm-unknown", [{}])).toEqual({ acked: 0, retried: 0, retriedAll: true });
  });
});

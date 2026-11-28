import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { openLocalWorkerEnv, type LocalWorkerEnv } from "./local-d1.ts";
import { makeHandler } from "./worker.ts";

const ENCRYPTION_KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const BOOTSTRAP_TOKEN = "fake-bootstrap-token";
const SECRET_A = "fake-secret-a";
const SECRET_B = "fake-secret-b";

type QueueMessage = { body: unknown };

const eventsQueue = {
  batches: [] as unknown[][],
  failing: false,
  async sendBatch(messages: QueueMessage[]): Promise<void> {
    if (this.failing) throw new Error("queue is down");
    this.batches.push(messages.map((message) => message.body));
  },
};

let local: LocalWorkerEnv;
let handler: (request: Request) => Promise<Response>;

// Local D1 setup takes about 2s and has exceeded the 5s default under load.
beforeAll(async () => {
  local = await openLocalWorkerEnv();
  // The fake stands in for the Queue binding; only sendBatch is used.
  const env = { ...local.env, ENCRYPTION_KEY, SUPERADMIN_BOOTSTRAP_TOKEN: BOOTSTRAP_TOKEN, EVENTS_QUEUE: eventsQueue as unknown as Queue };
  handler = makeHandler(env);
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

async function createClinic(channelId: string, secret: string, botUserId: string | null): Promise<string> {
  const response = await handler(
    new Request("https://api.test/organizations", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${BOOTSTRAP_TOKEN}` },
      body: JSON.stringify({ name: channelId, lineChannelId: channelId, lineChannelSecret: secret, lineChannelToken: "fake-token", timezone: "Asia/Bangkok" }),
    }),
  );
  const { id } = (await response.json()) as { id: string };
  await exec("UPDATE organizations SET line_bot_user_id = ? WHERE id = ?", botUserId, id);
  return id;
}

// Computed with node:crypto, not with the code under test.
const sign = (secret: string, body: string) => createHmac("sha256", secret).update(body).digest("base64");

type Delivery = { signature?: string | null; secret?: string };

function deliver(body: string, { signature, secret = SECRET_A }: Delivery = {}): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json" });
  const value = signature === undefined ? sign(secret, body) : signature;
  if (value !== null) headers.set("x-line-signature", value);
  return handler(new Request("https://api.test/line/webhook", { method: "POST", headers, body }));
}

const event = (id: string, type = "follow", userId = "U-patient-1", timestamp = 1000) => ({
  type,
  webhookEventId: id,
  timestamp,
  mode: "active",
  source: { type: "user", userId },
});

const payload = (events: unknown[], destination = "U-bot-a") => JSON.stringify({ destination, events });

type EventRow = { organization_id: string; line_event_id: string; event_type: string; line_user_id: string | null; occurred_at: number | null; processed_at: number | null };

const storedEvents = () => all<EventRow>("SELECT organization_id, line_event_id, event_type, line_user_id, occurred_at, processed_at FROM webhook_events ORDER BY organization_id, line_event_id");

let orgA: string;
let orgB: string;

beforeEach(async () => {
  for (const table of ["webhook_events", "users", "organizations"]) await exec(`DELETE FROM ${table}`);
  eventsQueue.batches = [];
  eventsQueue.failing = false;
  orgA = await createClinic("chan-a", SECRET_A, "U-bot-a");
  orgB = await createClinic("chan-b", SECRET_B, "U-bot-b");
});

describe("POST /line/webhook refusal", () => {
  test("a wrong signature answers 401, stores no row and enqueues nothing", async () => {
    const response = await deliver(payload([event("e1")]), { secret: "not-the-secret" });

    expect(response.status).toBe(401);
    expect(await storedEvents()).toEqual([]);
    expect(eventsQueue.batches).toEqual([]);
  });

  test("a missing signature, a malformed signature, an unknown destination and a clinic without a bot id all answer the same 401", async () => {
    await exec("UPDATE organizations SET line_bot_user_id = NULL WHERE id = ?", orgB);
    const body = payload([event("e1")]);
    const refused = [
      await deliver(body, { signature: null }),
      await deliver(body, { signature: "!!!not-base64!!!" }),
      await deliver(body, { signature: "" }),
      await deliver(payload([event("e1")], "U-bot-unknown")),
      await deliver(payload([event("e1")], "U-bot-b"), { secret: SECRET_B }),
      await deliver("not json"),
      await deliver(JSON.stringify({ events: [] })),
      await deliver(JSON.stringify({ destination: "U-bot-a", events: "nope" }), { secret: "not-the-secret" }),
      await deliver(JSON.stringify({ destination: "U-bot-a", events: [{ type: "follow" }] }), { secret: "not-the-secret" }),
    ];

    const bodies = await Promise.all(refused.map(async (response) => `${response.status} ${await response.text()}`));
    expect(new Set(bodies).size).toBe(1);
    expect(bodies[0]?.startsWith("401")).toBe(true);
    expect(await storedEvents()).toEqual([]);
    expect(eventsQueue.batches).toEqual([]);
  });

  test("a signature made with another clinic's secret is refused for this clinic", async () => {
    const response = await deliver(payload([event("e1")]), { secret: SECRET_B });

    expect(response.status).toBe(401);
  });

  test("a signature over a different body is refused", async () => {
    const response = await deliver(payload([event("e1")]), { signature: sign(SECRET_A, payload([event("e2")])) });

    expect(response.status).toBe(401);
    expect(await storedEvents()).toEqual([]);
  });
});

describe("POST /line/webhook malformed or oversize", () => {
  test("a correctly signed body whose events fail the schema answers 400 and stores nothing", async () => {
    for (const body of [JSON.stringify({ destination: "U-bot-a", events: "nope" }), JSON.stringify({ destination: "U-bot-a", events: [{ type: "follow" }] })]) {
      const response = await deliver(body);

      expect(response.status).toBe(400);
    }
    expect(await storedEvents()).toEqual([]);
    expect(eventsQueue.batches).toEqual([]);
  });

  test("a raw body over 1 MiB answers 413 and stores nothing, even with a correct signature", async () => {
    const body = JSON.stringify({ destination: "U-bot-a", events: [], padding: "x".repeat(1_048_576) });

    const response = await deliver(body);

    expect(response.status).toBe(413);
    expect(await storedEvents()).toEqual([]);
    expect(eventsQueue.batches).toEqual([]);
  });

  test("a body of exactly 1 MiB is accepted", async () => {
    const base = JSON.stringify({ destination: "U-bot-a", events: [], padding: "" });
    const body = JSON.stringify({ destination: "U-bot-a", events: [], padding: "x".repeat(1_048_576 - base.length) });
    expect(new TextEncoder().encode(body).length).toBe(1_048_576);

    expect((await deliver(body)).status).toBe(200);
  });
});

describe("POST /line/webhook storing", () => {
  test("a correct signature answers 200 and stores the event once with its user id and time", async () => {
    const response = await deliver(payload([event("e1", "follow", "U-patient-1", 1234)]));

    expect(response.status).toBe(200);
    expect(await storedEvents()).toEqual([
      { organization_id: orgA, line_event_id: "e1", event_type: "follow", line_user_id: "U-patient-1", occurred_at: 1234, processed_at: null },
    ]);
  });

  test("an empty events list, as sent by the LINE console Verify button, answers 200", async () => {
    const response = await deliver(payload([]));

    expect(response.status).toBe(200);
    expect(await storedEvents()).toEqual([]);
    expect(eventsQueue.batches).toEqual([]);
  });

  test("other event types and non-user sources are stored without a user id and are not enqueued", async () => {
    const response = await deliver(
      payload([
        { type: "message", webhookEventId: "m1", timestamp: 5, source: { type: "user", userId: "U-patient-1" } },
        { type: "follow", webhookEventId: "g1", timestamp: 6, source: { type: "group", groupId: "G1", userId: "U-patient-1" } },
      ]),
    );

    expect(response.status).toBe(200);
    const rows = await storedEvents();
    expect(rows.map((row) => [row.line_event_id, row.line_user_id])).toEqual([["g1", null], ["m1", null]]);
    expect(eventsQueue.batches).toEqual([]);
  });

  test("a delivery of more than 100 follow events is stored whole and enqueued in batches of at most 100", async () => {
    const events = Array.from({ length: 250 }, (_, index) => event(`e${index}`, "follow", `U-${index}`, index));

    const response = await deliver(payload(events));

    expect(response.status).toBe(200);
    expect((await storedEvents()).length).toBe(250);
    expect(eventsQueue.batches.map((batch) => batch.length)).toEqual([100, 100, 50]);
  });

  test("a failed later chunk answers 503 and keeps every row", async () => {
    const events = Array.from({ length: 150 }, (_, index) => event(`e${index}`, "follow", `U-${index}`, index));
    let calls = 0;
    const original = eventsQueue.sendBatch;
    eventsQueue.sendBatch = async function (this: typeof eventsQueue, messages: QueueMessage[]) {
      calls += 1;
      if (calls === 2) throw new Error("queue is down");
      return original.call(this, messages);
    };
    try {
      const response = await deliver(payload(events));

      expect(response.status).toBe(503);
      expect((await storedEvents()).length).toBe(150);
    } finally {
      eventsQueue.sendBatch = original;
    }
  });

  test("sends all follow and unfollow events in one batch whose bodies carry only the clinic and event ids", async () => {
    await deliver(payload([event("e1", "follow", "U-1", 1), event("e2", "unfollow", "U-1", 2), { type: "message", webhookEventId: "m1", timestamp: 3 }]));

    expect((await storedEvents()).map((row) => row.line_event_id)).toEqual(["e1", "e2", "m1"]);

    expect(eventsQueue.batches).toEqual([
      [
        { organizationId: orgA, lineEventId: "e1" },
        { organizationId: orgA, lineEventId: "e2" },
      ],
    ]);
  });

  test("the same event id in two clinics is two rows", async () => {
    await deliver(payload([event("shared")]));
    await deliver(payload([event("shared")], "U-bot-b"), { secret: SECRET_B });

    const rows = await storedEvents();
    expect(rows.map((row) => [row.organization_id, row.line_event_id]).sort()).toEqual([[orgA, "shared"], [orgB, "shared"]].sort());
  });
});

describe("POST /line/webhook redelivery", () => {
  test("a duplicate of an event that was already processed stores nothing new and enqueues nothing", async () => {
    await deliver(payload([event("e1")]));
    await exec("UPDATE webhook_events SET processed_at = 99 WHERE line_event_id = 'e1'");
    eventsQueue.batches = [];

    const response = await deliver(payload([event("e1")]));

    expect(response.status).toBe(200);
    expect((await storedEvents()).length).toBe(1);
    expect(eventsQueue.batches).toEqual([]);
  });

  test("a failed enqueue answers 503 and keeps the row, and a redelivery enqueues it again", async () => {
    eventsQueue.failing = true;
    const failed = await deliver(payload([event("e1")]));
    expect(failed.status).toBe(503);
    expect((await storedEvents()).length).toBe(1);
    expect(eventsQueue.batches).toEqual([]);

    eventsQueue.failing = false;
    const retried = await deliver(payload([event("e1")]));

    expect(retried.status).toBe(200);
    expect((await storedEvents()).length).toBe(1);
    expect(eventsQueue.batches).toEqual([[{ organizationId: orgA, lineEventId: "e1" }]]);
  });
});

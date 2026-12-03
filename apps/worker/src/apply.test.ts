import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { makeFakeBucket, type FakeBucket } from "./fake-bucket.ts";
import { openLocalWorkerEnv, type LocalWorkerEnv } from "./local-d1.ts";
import { Clock, LineClientUnwired } from "./services.ts";
import { callerFor, exec, rows, seedOrg, seedStaff, type Caller } from "./test-support.ts";
import { completeExpired } from "./apply.ts";
import { makeHandler } from "./worker.ts";

// 2026-12-01 10:00 in Asia/Bangkok.
const NOW = 1_796_094_000_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let local: LocalWorkerEnv;
let bucket: FakeBucket;
let call: Caller;
let staffA: string;
let staffB: string;

// Tests move the clock by assigning `now`.
let now = NOW;
const fixedClock = Layer.succeed(Clock, { nowMs: Effect.sync(() => now) });

function useEnv(env: Env): void {
  call = callerFor(makeHandler(env, LineClientUnwired, bucket.layer, fixedClock));
}

beforeAll(async () => {
  local = await openLocalWorkerEnv();
}, 30_000);

afterAll(async () => {
  await local.dispose();
});

beforeEach(async () => {
  const db = local.env.DB;
  for (const table of ["scheduled_jobs", "user_protocols", "protocol_details", "protocols", "users", "sessions", "staff_users", "organizations"]) {
    await exec(db, `DELETE FROM ${table}`);
  }
  await seedOrg(db, "org-a");
  await seedOrg(db, "org-b");
  staffA = await seedStaff(db, "org-a", "staff-a", "STAFF");
  staffB = await seedStaff(db, "org-b", "staff-b", "STAFF");
  await seedPatient("patient-a", "org-a");
  await seedPatient("patient-b", "org-b");
  bucket = makeFakeBucket();
  now = NOW;
  useEnv(local.env);
});

const seedPatient = (id: string, orgId: string) =>
  exec(local.env.DB, "INSERT INTO users (id, organization_id, line_user_id, display_name, status, created_at) VALUES (?, ?, ?, ?, 'ACTIVE', 1000)", id, orgId, `line-${id}`, id);

type Message = Record<string, unknown>;

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const text = (order: number, over: Message = {}): Message => ({
  order,
  messageType: "TEXT",
  content: `message ${order}`,
  repeatType: "DAILY",
  repeatUntil: "PROTOCOL_EXPIRY",
  sendTime: "09:00",
  ...over,
});

const protocolBody = (messages: Message[] = [text(1)], expiryDays = 3): Record<string, unknown> => ({
  name: "Knee recovery",
  condition: "Knee surgery",
  expiryDays,
  messages,
});

async function createProtocol(messages: Message[] = [text(1)], expiryDays = 3, cookie = staffA): Promise<string> {
  const response = await call("POST", "/protocols", cookie, protocolBody(messages, expiryDays));
  expect(response.status).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

const count = async (table: string): Promise<number> => (await rows<{ n: number }>(local.env.DB, `SELECT count(*) AS n FROM ${table}`))[0]?.n ?? -1;

type Preview = { appliedAt: number; expiresAt: number; sends: { scheduledAt: number; messageId: string }[] };

type JobRow = { id: string; user_protocol_id: string; detail_id: string; message_type: string; content: string; preview_url: string | null; alt_text: string | null; status: string; scheduled_at: number };

const jobs = () =>
  rows<JobRow>(local.env.DB, "SELECT id, user_protocol_id, detail_id, message_type, content, preview_url, alt_text, status, scheduled_at FROM scheduled_jobs ORDER BY scheduled_at, detail_id");

const apply = (protocolId: string, patientId = "patient-a", cookie = staffA) => call("POST", "/applications", cookie, { patientId, protocolId });
const preview = (protocolId: string, patientId = "patient-a", cookie = staffA) => call("POST", "/applications/preview", cookie, { patientId, protocolId });

const BKK_DEC_1_1130_UTC = 1_796_124_600_000;
const DAILY_0900_BKK = [1_796_176_800_000, 1_796_263_200_000, 1_796_349_600_000];

describe("POST /protocols/overview", () => {
  test("lists the sends of the unsaved form from now in the clinic timezone, sorted, with the message index", async () => {
    const response = await call("POST", "/protocols/overview", staffA, {
      expiryDays: 3,
      messages: [
        { repeatType: "DAILY", repeatUntil: "PROTOCOL_EXPIRY", sendTime: "09:00" },
        { repeatType: "ONCE", sendTime: "18:30" },
      ],
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      appliedAt: NOW,
      expiresAt: NOW + 3 * DAY,
      sends: [
        { scheduledAt: BKK_DEC_1_1130_UTC, messageIndex: 1 },
        { scheduledAt: DAILY_0900_BKK[0], messageIndex: 0 },
        { scheduledAt: DAILY_0900_BKK[1], messageIndex: 0 },
        { scheduledAt: DAILY_0900_BKK[2], messageIndex: 0 },
      ],
    });
  });

  test("shows the same instants as the apply preview of the saved protocol at the same moment", async () => {
    const messages = [text(1), text(2, { repeatType: "WEEKLY", dayOfWeek: 3, sendTime: "21:15" }), text(3, { repeatType: "ONCE", sendTime: "18:30" })];
    const protocolId = await createProtocol(messages, 10);
    const overview = (await (await call("POST", "/protocols/overview", staffA, {
      expiryDays: 10,
      messages: messages.map(({ repeatType, repeatUntil, dayOfWeek, sendTime }) => ({ repeatType, repeatUntil, dayOfWeek, sendTime })),
    })).json()) as { appliedAt: number; expiresAt: number; sends: { scheduledAt: number; messageIndex: number }[] };

    const applied = (await (await preview(protocolId)).json()) as Preview;

    const protocol = (await (await call("GET", `/protocols/${protocolId}`, staffA)).json()) as { messages: { id: string }[] };
    const indexOf = (id: string) => protocol.messages.findIndex((message) => message.id === id);
    expect(applied.sends.length).toBeGreaterThan(10);
    expect(overview.appliedAt).toBe(applied.appliedAt);
    expect(overview.expiresAt).toBe(applied.expiresAt);
    expect(overview.sends).toEqual(applied.sends.map((send) => ({ scheduledAt: send.scheduledAt, messageIndex: indexOf(send.messageId) })));
  });

  test("refuses a rule the protocol form would refuse, without echoing the input", async () => {
    const response = await call("POST", "/protocols/overview", staffA, { expiryDays: 3, messages: [{ repeatType: "DAILY", sendTime: "25:99" }] });

    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain("25:99");
  });

  test("refuses a bad payload without echoing the input", async () => {
    const response = await call("POST", "/protocols/overview", staffA, { expiryDays: "SECRET-VALUE", messages: [] });

    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain("SECRET-VALUE");
  });

  test("refuses more than 10000 sends", async () => {
    const message = { repeatType: "DAILY", repeatUntil: "PROTOCOL_EXPIRY", sendTime: "09:00" };

    const response = await call("POST", "/protocols/overview", staffA, { expiryDays: 3650, messages: [message, message, message] });

    expect(response.status).toBe(422);
  });
});

describe("POST /applications/preview", () => {
  test("lists the sends of the live messages from now to now plus expiryDays, by time then message order, and writes nothing", async () => {
    const protocolId = await createProtocol([text(2, { sendTime: "09:00" }), text(1, { sendTime: "09:00" })]);
    const protocol = (await (await call("GET", `/protocols/${protocolId}`, staffA)).json()) as { messages: { id: string; order: number }[] };
    const first = protocol.messages[0]?.id;
    const second = protocol.messages[1]?.id;

    const response = await preview(protocolId);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      appliedAt: NOW,
      expiresAt: NOW + 3 * DAY,
      sends: DAILY_0900_BKK.flatMap((scheduledAt) => [
        { scheduledAt, messageId: first },
        { scheduledAt, messageId: second },
      ]),
    });
    expect(await count("user_protocols")).toBe(0);
    expect(await count("scheduled_jobs")).toBe(0);
  });

  test("a preview that expands to zero sends is still a 200 with an empty list", async () => {
    const protocolId = await createProtocol([text(1, { repeatType: "ONCE", repeatValue: "2026-11-01" })]);

    const response = await preview(protocolId);

    expect(((await response.json()) as Preview).sends).toEqual([]);
  });

  test("another clinic's patient or protocol is not found", async () => {
    const own = await createProtocol();
    const foreign = await createProtocol([text(1)], 3, staffB);

    const foreignPatient = await preview(own, "patient-b");
    const foreignProtocol = await preview(foreign);

    expect(foreignPatient.status).toBe(404);
    expect(((await foreignPatient.json()) as { _tag: string })._tag).toBe("PatientNotFound");
    expect(foreignProtocol.status).toBe(404);
    expect(((await foreignProtocol.json()) as { _tag: string })._tag).toBe("ProtocolNotFound");
  });

  test("an archived protocol is not found", async () => {
    const protocolId = await createProtocol();
    await exec(local.env.DB, "UPDATE protocols SET archived_at = 5 WHERE id = ?", protocolId);

    expect((await preview(protocolId)).status).toBe(404);
  });

  test("refuses more than 10000 sends", async () => {
    const protocolId = await createProtocol([text(1), text(2), text(3)], 3650);

    expect((await preview(protocolId)).status).toBe(422);
  });
});

describe("POST /applications", () => {
  test("creates one ACTIVE application and a PENDING job per send, each snapshotting its message", async () => {
    bucket.objects.set(`org-a/${uuid(1)}.mp4`, { size: 100, contentType: "video/mp4" });
    bucket.objects.set(`org-a/${uuid(2)}.jpg`, { size: 100, contentType: "image/jpeg" });
    const protocolId = await createProtocol(
      [
        text(1, { repeatType: "ONCE", sendTime: "18:30" }),
        text(2, { messageType: "FLEX", content: '{"type":"bubble"}', altText: "Daily tip", repeatType: "ONCE", sendTime: "19:30" }),
        text(3, { messageType: "VIDEO", content: `org-a/${uuid(1)}.mp4`, previewUrl: `org-a/${uuid(2)}.jpg`, repeatType: "ONCE", sendTime: "20:30" }),
      ],
      3,
    );
    const protocol = (await (await call("GET", `/protocols/${protocolId}`, staffA)).json()) as { messages: { id: string }[] };
    const [first, second, third] = protocol.messages.map((message) => message.id) as [string, string, string];

    const response = await apply(protocolId);

    expect(response.status).toBe(201);
    const body = (await response.json()) as { id: string; jobCount: number };
    expect(body.jobCount).toBe(3);
    expect(await rows(local.env.DB, "SELECT user_id, protocol_id, applied_at, expires_at, status FROM user_protocols WHERE id = ?", body.id)).toEqual([
      { user_id: "patient-a", protocol_id: protocolId, applied_at: NOW, expires_at: NOW + 3 * DAY, status: "ACTIVE" },
    ]);
    const stored = await jobs();
    expect(new Set(stored.map((job) => job.id)).size).toBe(3);
    expect(stored.map(({ id: _id, ...rest }) => rest)).toEqual([
      { user_protocol_id: body.id, detail_id: first, message_type: "TEXT", content: "message 1", preview_url: null, alt_text: null, status: "PENDING", scheduled_at: BKK_DEC_1_1130_UTC },
      { user_protocol_id: body.id, detail_id: second, message_type: "FLEX", content: '{"type":"bubble"}', preview_url: null, alt_text: "Daily tip", status: "PENDING", scheduled_at: BKK_DEC_1_1130_UTC + HOUR },
      { user_protocol_id: body.id, detail_id: third, message_type: "VIDEO", content: `org-a/${uuid(1)}.mp4`, preview_url: `org-a/${uuid(2)}.jpg`, alt_text: null, status: "PENDING", scheduled_at: BKK_DEC_1_1130_UTC + 2 * HOUR },
    ]);
  });

  test("creates more than 100 jobs", async () => {
    const protocolId = await createProtocol([text(1)], 150);

    const response = await apply(protocolId);

    expect(response.status).toBe(201);
    expect(((await response.json()) as { jobCount: number }).jobCount).toBe(150);
    expect(await count("scheduled_jobs")).toBe(150);
  });

  test("editing the template afterwards leaves the stored job snapshots unchanged", async () => {
    const protocolId = await createProtocol([text(1, { content: "before" })]);
    await apply(protocolId);

    const edit = await call("PUT", `/protocols/${protocolId}`, staffA, protocolBody([text(1, { content: "after" })]));

    expect(edit.status).toBe(204);
    expect((await jobs()).map((job) => job.content)).toEqual(["before", "before", "before"]);
  });

  test("refuses an application with zero sends and writes nothing", async () => {
    const protocolId = await createProtocol([text(1, { repeatType: "ONCE", repeatValue: "2026-11-01" })]);

    const response = await apply(protocolId);

    expect(response.status).toBe(422);
    expect(await count("user_protocols")).toBe(0);
    expect(await count("scheduled_jobs")).toBe(0);
  });

  test("refuses more than 10000 sends and writes nothing", async () => {
    const protocolId = await createProtocol([text(1), text(2), text(3)], 3650);

    expect((await apply(protocolId)).status).toBe(422);
    expect(await count("user_protocols")).toBe(0);
    expect(await count("scheduled_jobs")).toBe(0);
  });

  test("a template edited between expansion and the batch gives 409 and writes nothing", async () => {
    const protocolId = await createProtocol([text(1)]);
    let batches = 0;
    const racing = new Proxy(local.env.DB, {
      get(inner, property) {
        const value: unknown = Reflect.get(inner, property);
        if (typeof value !== "function") return value;
        if (property !== "batch") return value.bind(inner);
        return async (statements: D1PreparedStatement[]) => {
          batches += 1;
          // The second batch is the apply write; a Lane 7 style edit lands just before it.
          if (batches === 2) {
            await exec(local.env.DB, "UPDATE protocol_details SET removed_at = 1 WHERE protocol_id = ?", protocolId);
            await exec(local.env.DB, "INSERT INTO protocol_details (id, protocol_id, \"order\", message_type, content, repeat_type, send_time, repeat_until) VALUES ('new-detail', ?, 1, 'TEXT', 'edited', 'DAILY', '09:00', 'PROTOCOL_EXPIRY')", protocolId);
          }
          return inner.batch(statements);
        };
      },
    });
    useEnv({ ...local.env, DB: racing });

    const response = await apply(protocolId);

    expect(response.status).toBe(409);
    expect(await count("user_protocols")).toBe(0);
    expect(await count("scheduled_jobs")).toBe(0);
  });

  test("another clinic's patient or protocol is not found and writes nothing", async () => {
    const own = await createProtocol();
    const foreign = await createProtocol([text(1)], 3, staffB);

    const foreignPatient = await apply(own, "patient-b");
    const foreignProtocol = await apply(foreign);

    expect(foreignPatient.status).toBe(404);
    expect(foreignProtocol.status).toBe(404);
    expect(await count("user_protocols")).toBe(0);
    expect(await count("scheduled_jobs")).toBe(0);
  });

  test("an archived protocol is refused and writes nothing", async () => {
    const protocolId = await createProtocol();
    await exec(local.env.DB, "UPDATE protocols SET archived_at = 5 WHERE id = ?", protocolId);

    expect((await apply(protocolId)).status).toBe(404);
    expect(await count("user_protocols")).toBe(0);
  });

  test("refuses invalid input without echoing it", async () => {
    const response = await call("POST", "/applications", staffA, { patientId: 12_345, protocolId: "SECRET-VALUE" });

    expect(response.status).toBe(400);
    const body = await response.text();
    expect(body).not.toContain("12345");
    expect(body).not.toContain("SECRET-VALUE");
  });

  test("refuses a request without a session", async () => {
    expect((await call("POST", "/applications", undefined, { patientId: "patient-a", protocolId: "x" })).status).toBe(401);
  });
});

const D = (k: number) => 1_796_176_800_000 + k * DAY;

type ApplicationRow = { expires_at: number; status: string };

const application = async (id: string) => (await rows<ApplicationRow>(local.env.DB, "SELECT expires_at, status FROM user_protocols WHERE id = ?", id))[0];
const applied = async (protocolId: string, patientId = "patient-a", cookie = staffA): Promise<string> => {
  const response = await apply(protocolId, patientId, cookie);
  expect(response.status).toBe(201);
  return ((await response.json()) as { id: string }).id;
};
const patch = (id: string, expiresAt: unknown, cookie = staffA) => call("PATCH", `/applications/${id}`, cookie, { expiresAt });
const remove = (id: string, cookie = staffA) => call("DELETE", `/applications/${id}`, cookie);
const tag = async (response: Response) => ((await response.json()) as { _tag: string })._tag;
const statuses = async () => (await jobs()).map((job) => job.status);
const setJobStatus = (status: string, at: number) => exec(local.env.DB, "UPDATE scheduled_jobs SET status = ? WHERE scheduled_at = ?", status, at);

/** Lands `competing` just before the second batch of the request, which is the write after the read. */
function raceBeforeWrite(competing: () => Promise<void>): void {
  let batches = 0;
  const racing = new Proxy(local.env.DB, {
    get(inner, property) {
      const value: unknown = Reflect.get(inner, property);
      if (typeof value !== "function") return value;
      if (property !== "batch") return value.bind(inner);
      return async (statements: D1PreparedStatement[]) => {
        batches += 1;
        if (batches === 2) await competing();
        return inner.batch(statements);
      };
    },
  });
  useEnv({ ...local.env, DB: racing });
}

describe("PATCH /applications/:id", () => {
  test("shortening skips only future PENDING jobs at or after the new expiry", async () => {
    const id = await applied(await createProtocol([text(1)], 5));
    for (const [status, at] of [["SENT", D(0)], ["FAILED", D(1)], ["QUEUED", D(4)]] as const) await setJobStatus(status, at);
    now = D(1) + HOUR;

    const response = await patch(id, D(3));

    expect(response.status).toBe(204);
    expect(await statuses()).toEqual(["SENT", "FAILED", "PENDING", "SKIPPED", "QUEUED"]);
    expect(await application(id)).toEqual({ expires_at: D(3), status: "ACTIVE" });
    expect(await count("scheduled_jobs")).toBe(5);
  });

  test("shortening into the past completes the application and leaves past jobs alone", async () => {
    const id = await applied(await createProtocol([text(1)], 5));
    await setJobStatus("SENT", D(0));
    await setJobStatus("FAILED", D(1));
    now = D(2) + HOUR;

    const response = await patch(id, D(1) + HOUR);

    expect(response.status).toBe(204);
    expect(await statuses()).toEqual(["SENT", "FAILED", "PENDING", "SKIPPED", "SKIPPED"]);
    expect(await application(id)).toEqual({ expires_at: D(1) + HOUR, status: "COMPLETED" });
  });

  test("extending inserts only future instants with no job, copying the snapshot, and never repeats a SKIPPED or SENT instant", async () => {
    const id = await applied(await createProtocol([text(1, { messageType: "FLEX", content: '{"type":"bubble"}', altText: "Daily tip" })], 3));
    await setJobStatus("SENT", D(0));
    await setJobStatus("SKIPPED", D(1));

    const response = await patch(id, NOW + 5 * DAY);

    expect(response.status).toBe(204);
    const stored = await jobs();
    expect(stored.map((job) => [job.scheduled_at, job.status])).toEqual([[D(0), "SENT"], [D(1), "SKIPPED"], [D(2), "PENDING"], [D(3), "PENDING"], [D(4), "PENDING"]]);
    expect(stored.slice(3).map(({ id: _id, detail_id: _detail, scheduled_at: _at, ...rest }) => rest)).toEqual([
      { user_protocol_id: id, message_type: "FLEX", content: '{"type":"bubble"}', preview_url: null, alt_text: "Daily tip", status: "PENDING" },
      { user_protocol_id: id, message_type: "FLEX", content: '{"type":"bubble"}', preview_url: null, alt_text: "Daily tip", status: "PENDING" },
    ]);
    expect(new Set(stored.map((job) => job.id)).size).toBe(5);
    expect(await application(id)).toEqual({ expires_at: NOW + 5 * DAY, status: "ACTIVE" });
  });

  test("shortening and then extending back does not recreate the skipped sends", async () => {
    const id = await applied(await createProtocol([text(1)], 3));

    expect((await patch(id, D(1))).status).toBe(204);
    expect((await patch(id, NOW + 3 * DAY)).status).toBe(204);

    expect((await jobs()).map((job) => [job.scheduled_at, job.status])).toEqual([[D(0), "PENDING"], [D(1), "SKIPPED"], [D(2), "SKIPPED"]]);
    expect(await application(id)).toEqual({ expires_at: NOW + 3 * DAY, status: "ACTIVE" });
  });

  test("after a template edit, extending adds no second job for an instant a retired message already has", async () => {
    const protocolId = await createProtocol([text(1, { content: "before" })], 3);
    const id = await applied(protocolId);
    expect((await call("PUT", `/protocols/${protocolId}`, staffA, protocolBody([text(1, { content: "after" })]))).status).toBe(204);

    const response = await patch(id, NOW + 5 * DAY);

    expect(response.status).toBe(204);
    expect((await jobs()).map((job) => [job.scheduled_at, job.content])).toEqual([[D(0), "before"], [D(1), "before"], [D(2), "before"], [D(3), "after"], [D(4), "after"]]);
  });

  test("after the clinic timezone changes, extending inserts the shifted instants next to the old ones", async () => {
    const id = await applied(await createProtocol([text(1)], 3));
    await exec(local.env.DB, "UPDATE organizations SET timezone = 'Asia/Tokyo' WHERE id = 'org-a'");

    expect((await patch(id, NOW + 5 * DAY)).status).toBe(204);

    expect((await jobs()).map((job) => job.scheduled_at)).toEqual([D(0) - 2 * HOUR, D(0), D(1) - 2 * HOUR, D(1), D(2) - 2 * HOUR, D(2), D(3) - 2 * HOUR, D(4) - 2 * HOUR]);
  });

  test("two live messages sharing a new instant each get a job", async () => {
    const id = await applied(await createProtocol([text(1), text(2)], 3));

    expect((await patch(id, NOW + 4 * DAY)).status).toBe(204);

    expect((await jobs()).filter((job) => job.scheduled_at === D(3)).map((job) => job.content).sort()).toEqual(["message 1", "message 2"]);
    expect(await count("scheduled_jobs")).toBe(8);
  });

  test("extending a COMPLETED application revives it to ACTIVE", async () => {
    const id = await applied(await createProtocol([text(1)], 3));
    await exec(local.env.DB, "UPDATE user_protocols SET status = 'COMPLETED' WHERE id = ?", id);
    now = NOW + 4 * DAY;

    const response = await patch(id, NOW + 10 * DAY);

    expect(response.status).toBe(204);
    expect(await application(id)).toEqual({ expires_at: NOW + 10 * DAY, status: "ACTIVE" });
    expect((await jobs()).filter((job) => job.scheduled_at > now).length).toBe(6);
    expect(await count("scheduled_jobs")).toBe(9);
  });

  test("the same expiry changes nothing", async () => {
    const id = await applied(await createProtocol([text(1)], 3));

    expect((await patch(id, NOW + 3 * DAY)).status).toBe(204);

    expect(await statuses()).toEqual(["PENDING", "PENDING", "PENDING"]);
    expect(await application(id)).toEqual({ expires_at: NOW + 3 * DAY, status: "ACTIVE" });
  });

  test("an archived protocol does not block editing", async () => {
    const protocolId = await createProtocol([text(1)], 3);
    const id = await applied(protocolId);
    await exec(local.env.DB, "UPDATE protocols SET archived_at = 5 WHERE id = ?", protocolId);

    expect((await patch(id, NOW + 4 * DAY)).status).toBe(204);

    expect(await count("scheduled_jobs")).toBe(4);
  });

  test("a second edit that read the old expiry gets 409 and inserts no duplicate", async () => {
    const id = await applied(await createProtocol([text(1)], 3));
    const second = callerFor(makeHandler(local.env, LineClientUnwired, bucket.layer, fixedClock));
    raceBeforeWrite(async () => {
      expect((await second("PATCH", `/applications/${id}`, staffA, { expiresAt: NOW + 4 * DAY })).status).toBe(204);
    });

    const response = await patch(id, NOW + 5 * DAY);

    expect(response.status).toBe(409);
    expect(await tag(response)).toBe("ApplicationChanged");
    expect((await jobs()).map((job) => job.scheduled_at)).toEqual([D(0), D(1), D(2), D(3)]);
    expect(await application(id)).toEqual({ expires_at: NOW + 4 * DAY, status: "ACTIVE" });
  });

  test("live messages changed between expansion and the write give 409 and change nothing", async () => {
    const protocolId = await createProtocol([text(1)], 3);
    const id = await applied(protocolId);
    raceBeforeWrite(async () => {
      await exec(local.env.DB, "UPDATE protocol_details SET removed_at = 1 WHERE protocol_id = ?", protocolId);
      await exec(local.env.DB, "INSERT INTO protocol_details (id, protocol_id, \"order\", message_type, content, repeat_type, send_time, repeat_until) VALUES ('new-detail', ?, 1, 'TEXT', 'edited', 'DAILY', '09:00', 'PROTOCOL_EXPIRY')", protocolId);
    });

    const response = await patch(id, NOW + 5 * DAY);

    expect(response.status).toBe(409);
    expect(await count("scheduled_jobs")).toBe(3);
    expect(await application(id)).toEqual({ expires_at: NOW + 3 * DAY, status: "ACTIVE" });
  });

  test("an application removed between the edit's read and its write is not extended, and stays CANCELLED", async () => {
    const id = await applied(await createProtocol([text(1)], 3));
    raceBeforeWrite(async () => {
      expect((await remove(id)).status).toBe(204);
    });

    const response = await patch(id, NOW + 5 * DAY);

    expect(response.status).toBe(409);
    expect(await tag(response)).toBe("ApplicationChanged");
    expect(await application(id)).toEqual({ expires_at: NOW + 3 * DAY, status: "CANCELLED" });
    expect(await statuses()).toEqual(["SKIPPED", "SKIPPED", "SKIPPED"]);
  });

  test("an expiry that was extended and shortened back during the edit still gets no second job for an instant", async () => {
    const id = await applied(await createProtocol([text(1)], 3));
    raceBeforeWrite(async () => {
      expect((await patch(id, NOW + 4 * DAY)).status).toBe(204);
      expect((await patch(id, NOW + 3 * DAY)).status).toBe(204);
    });

    const response = await patch(id, NOW + 5 * DAY);

    expect(response.status).toBe(204);
    expect((await jobs()).map((job) => [job.scheduled_at, job.status])).toEqual([[D(0), "PENDING"], [D(1), "PENDING"], [D(2), "PENDING"], [D(3), "SKIPPED"], [D(4), "PENDING"]]);
    expect(await application(id)).toEqual({ expires_at: NOW + 5 * DAY, status: "ACTIVE" });
  });

  test("refuses more than 10000 sends and changes nothing", async () => {
    const id = await applied(await createProtocol([text(1), text(2), text(3)], 3));

    const response = await patch(id, NOW + 3650 * DAY);

    expect(response.status).toBe(422);
    expect(await count("scheduled_jobs")).toBe(9);
    expect(await application(id)).toEqual({ expires_at: NOW + 3 * DAY, status: "ACTIVE" });
  });

  test("a CANCELLED application rejects an edit", async () => {
    const id = await applied(await createProtocol());
    await remove(id);

    const response = await patch(id, NOW + 4 * DAY);

    expect(response.status).toBe(409);
    expect(await tag(response)).toBe("ApplicationCancelled");
    expect(await statuses()).toEqual(["SKIPPED", "SKIPPED", "SKIPPED"]);
  });

  test("another clinic gets 404 and nothing changes", async () => {
    const id = await applied(await createProtocol());

    const response = await patch(id, NOW + 4 * DAY, staffB);

    expect(response.status).toBe(404);
    expect(await tag(response)).toBe("ApplicationNotFound");
    expect(await count("scheduled_jobs")).toBe(3);
    expect(await application(id)).toEqual({ expires_at: NOW + 3 * DAY, status: "ACTIVE" });
  });

  test("an unknown id is 404", async () => {
    expect((await patch("missing", NOW + 4 * DAY)).status).toBe(404);
  });

  test("refuses an invalid expiresAt without echoing it", async () => {
    const id = await applied(await createProtocol());

    for (const value of ["SECRET-VALUE", 1.5, NOW, NOW - 1, NOW + 3650 * DAY + 1]) {
      const response = await patch(id, value);
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain(String(value));
    }
    expect(await application(id)).toEqual({ expires_at: NOW + 3 * DAY, status: "ACTIVE" });
  });

  test("refuses a request without a session", async () => {
    expect((await call("PATCH", "/applications/x", undefined, { expiresAt: NOW + DAY })).status).toBe(401);
  });
});

describe("DELETE /applications/:id", () => {
  test("cancels the application and skips its PENDING jobs only", async () => {
    const id = await applied(await createProtocol([text(1)], 4));
    await setJobStatus("SENT", D(0));
    await setJobStatus("FAILED", D(1));
    await setJobStatus("QUEUED", D(2));

    const response = await remove(id);

    expect(response.status).toBe(204);
    expect(await statuses()).toEqual(["SENT", "FAILED", "QUEUED", "SKIPPED"]);
    expect((await application(id))?.status).toBe("CANCELLED");
  });

  test("a second remove is 409", async () => {
    const id = await applied(await createProtocol());
    await remove(id);

    const response = await remove(id);

    expect(response.status).toBe(409);
    expect(await tag(response)).toBe("ApplicationCancelled");
  });

  test("a COMPLETED application can be removed, and an archived protocol does not block it", async () => {
    const protocolId = await createProtocol();
    const id = await applied(protocolId);
    await exec(local.env.DB, "UPDATE user_protocols SET status = 'COMPLETED' WHERE id = ?", id);
    await exec(local.env.DB, "UPDATE protocols SET archived_at = 5 WHERE id = ?", protocolId);

    expect((await remove(id)).status).toBe(204);

    expect((await application(id))?.status).toBe("CANCELLED");
    expect(await statuses()).toEqual(["SKIPPED", "SKIPPED", "SKIPPED"]);
  });

  test("another clinic gets 404 and nothing changes", async () => {
    const id = await applied(await createProtocol());

    const response = await remove(id, staffB);

    expect(response.status).toBe(404);
    expect(await tag(response)).toBe("ApplicationNotFound");
    expect(await statuses()).toEqual(["PENDING", "PENDING", "PENDING"]);
    expect((await application(id))?.status).toBe("ACTIVE");
  });

  test("refuses a request without a session", async () => {
    expect((await call("DELETE", "/applications/x")).status).toBe(401);
  });
});

describe("POST /applications when the protocol or patient changes between expansion and write", () => {
  test.each([
    ["the protocol is archived", "UPDATE protocols SET archived_at = 5 WHERE id = (SELECT id FROM protocols)"],
    ["the protocol expiry changes", "UPDATE protocols SET expiry_days = 5 WHERE id = (SELECT id FROM protocols)"],
    ["the patient moves to the other clinic", "UPDATE users SET organization_id = 'org-b' WHERE id = 'patient-a'"],
  ])("%s: 409 and nothing is written", async (_name, statement) => {
    const protocolId = await createProtocol([text(1)], 3);
    raceBeforeWrite(() => exec(local.env.DB, statement));

    const response = await apply(protocolId);

    expect(response.status).toBe(409);
    expect(await count("user_protocols")).toBe(0);
    expect(await count("scheduled_jobs")).toBe(0);
  });
});

describe("completeExpired", () => {
  test("completes ACTIVE applications whose expiry is at or before the time, and touches nothing else", async () => {
    const protocolId = await createProtocol();
    const live = await applied(protocolId);
    const insert = (id: string, expiresAt: number, status: string) =>
      exec(local.env.DB, "INSERT INTO user_protocols (id, user_id, protocol_id, applied_at, expires_at, status) VALUES (?, 'patient-a', ?, 1, ?, ?)", id, protocolId, expiresAt, status);
    await insert("due", 5000, "ACTIVE");
    await insert("later", 5001, "ACTIVE");
    await insert("cancelled", 100, "CANCELLED");
    await insert("done", 100, "COMPLETED");

    const result = await completeExpired(local.env.DB, 5000);

    expect(result).toEqual({ completedCount: 1 });
    const stored = await rows(local.env.DB, "SELECT id, status FROM user_protocols ORDER BY id");
    expect(stored).toEqual([
      { id: "cancelled", status: "CANCELLED" },
      { id: "done", status: "COMPLETED" },
      { id: "due", status: "COMPLETED" },
      { id: live, status: "ACTIVE" },
      { id: "later", status: "ACTIVE" },
    ].sort((a, b) => (a.id < b.id ? -1 : 1)));
    expect(await statuses()).toEqual(["PENDING", "PENDING", "PENDING"]);
  });
});

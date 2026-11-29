import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { makeFakeBucket, type FakeBucket, type FakeBucketOptions } from "./fake-bucket.ts";
import { openLocalWorkerEnv, type LocalWorkerEnv } from "./local-d1.ts";
import { callerFor, exec, rows, seedOrg, seedStaff, spyOnD1, type Caller } from "./test-support.ts";
import { LineClientUnwired } from "./services.ts";
import { makeHandler } from "./worker.ts";

const MB = 1024 * 1024;

let local: LocalWorkerEnv;
let bucket: FakeBucket;
let call: Caller;
let staffA: string;
let adminA: string;
let staffB: string;

beforeAll(async () => {
  local = await openLocalWorkerEnv();
}, 30_000);

afterAll(async () => {
  await local.dispose();
});

function useBucket(options: FakeBucketOptions = {}): void {
  bucket = makeFakeBucket(options);
  call = callerFor(makeHandler(local.env, LineClientUnwired, bucket.layer));
}

beforeEach(async () => {
  const db = local.env.DB;
  for (const table of ["scheduled_jobs", "user_protocols", "protocol_details", "protocols", "users", "sessions", "staff_users", "organizations"]) {
    await exec(db, `DELETE FROM ${table}`);
  }
  await exec(db, "DROP TRIGGER IF EXISTS fail_on_boom");
  await seedOrg(db, "org-a");
  await seedOrg(db, "org-b");
  staffA = await seedStaff(db, "org-a", "staff-a", "STAFF");
  adminA = await seedStaff(db, "org-a", "admin-a", "ADMIN");
  staffB = await seedStaff(db, "org-b", "staff-b", "STAFF");
  useBucket();
});

type Message = Record<string, unknown>;

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function stored(key: string, size = 100): string {
  bucket.objects.set(key, { size, contentType: "image/png" });
  return key;
}

const text = (order: number, over: Message = {}): Message => ({
  order,
  messageType: "TEXT",
  content: `message ${order}`,
  repeatType: "DAILY",
  repeatUntil: "PROTOCOL_EXPIRY",
  sendTime: "09:00",
  ...over,
});

const protocolBody = (messages: Message[] = [text(1)], over: Message = {}): Record<string, unknown> => ({
  name: "Knee recovery",
  condition: "Knee surgery",
  description: "After the operation",
  expiryDays: 30,
  messages,
  ...over,
});

async function create(body: unknown, cookie = staffA): Promise<Response> {
  return call("POST", "/protocols", cookie, body);
}

async function createOk(body: unknown = protocolBody(), cookie = staffA): Promise<string> {
  const response = await create(body, cookie);
  expect(response.status).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

async function reasonOf(response: Response): Promise<string | undefined> {
  expect(response.status).toBe(400);
  return ((await response.json()) as { reason?: string }).reason;
}

type DetailRow = {
  id: string;
  order: number;
  message_type: string;
  content: string;
  repeat_type: string;
  send_time: string;
  day_of_week: number | null;
  day_of_month: number | null;
  repeat_until: string;
  repeat_value: string | null;
  preview_url: string | null;
  alt_text: string | null;
  removed_at: number | null;
};

const liveDetails = (protocolId: string) =>
  rows<DetailRow>(local.env.DB, 'SELECT id, "order", message_type, content, repeat_type, send_time, day_of_week, day_of_month, repeat_until, repeat_value, preview_url, alt_text, removed_at FROM protocol_details WHERE protocol_id = ? AND removed_at IS NULL ORDER BY "order"', protocolId);

const count = async (table: string): Promise<number> => (await rows<{ n: number }>(local.env.DB, `SELECT count(*) AS n FROM ${table}`))[0]?.n ?? -1;

type ProtocolView = { id: string; name: string; condition: string; description: string | null; expiryDays: number; createdAt: number; messages: Message[] };

async function fetchProtocol(id: string, cookie = staffA): Promise<ProtocolView> {
  const response = await call("GET", `/protocols/${id}`, cookie);
  expect(response.status).toBe(200);
  return (await response.json()) as ProtocolView;
}

describe("POST /protocols", () => {
  test("checks a key used in several messages once", async () => {
    const image = stored(`org-a/${uuid(1)}.png`);

    await createOk(protocolBody([text(1, { messageType: "IMAGE", content: image }), text(2, { messageType: "IMAGE", content: image }), text(3, { messageType: "IMAGE", content: image })]));

    expect(bucket.heads).toEqual([image]);
  });

  test("refuses a request without a session", async () => {
    expect((await call("POST", "/protocols", undefined, protocolBody())).status).toBe(401);
  });

  test("saves the protocol and all its messages in one batch and nothing outside it", async () => {
    const spy = spyOnD1(local.env.DB);
    call = callerFor(makeHandler({ ...local.env, DB: spy.db }, LineClientUnwired, bucket.layer));

    await createOk(protocolBody([text(1), text(2), text(3)]));

    expect(spy.batches).toEqual([2]);
    expect(spy.direct.filter((sql) => /^\s*(insert|update|delete)/i.test(sql))).toEqual([]);
  });

  test("an STAFF member creates a protocol, and GET returns it with messages ordered by order", async () => {
    const id = await createOk(protocolBody([text(2), text(1, { content: "first" })]));

    const view = await fetchProtocol(id);

    expect(view).toMatchObject({ id, name: "Knee recovery", condition: "Knee surgery", description: "After the operation", expiryDays: 30 });
    expect(view.messages).toEqual([
      {
        id: expect.any(String),
        order: 1,
        messageType: "TEXT",
        content: "first",
        repeatType: "DAILY",
        sendTime: "09:00",
        dayOfWeek: null,
        dayOfMonth: null,
        repeatUntil: "PROTOCOL_EXPIRY",
        repeatValue: null,
        previewUrl: null,
        altText: null,
      },
      expect.objectContaining({ order: 2, content: "message 2" }),
    ]);
  });

  test("a failing message leaves no protocol row and no detail rows", async () => {
    await exec(local.env.DB, "CREATE TRIGGER fail_on_boom BEFORE INSERT ON protocol_details WHEN NEW.content = 'boom' BEGIN SELECT RAISE(ABORT, 'boom'); END");

    const response = await create(protocolBody([text(1), text(2, { content: "boom" })]));

    expect(response.status).toBe(503);
    expect(await count("protocols")).toBe(0);
    expect(await count("protocol_details")).toBe(0);
  });

  test("saves 100 messages, which needs several inserts because a statement binds at most 100 values", async () => {
    const spy = spyOnD1(local.env.DB);
    call = callerFor(makeHandler({ ...local.env, DB: spy.db }, LineClientUnwired, bucket.layer));
    const messages = Array.from({ length: 100 }, (_, i) => text(i + 1));

    const id = await createOk(protocolBody(messages));

    expect((await liveDetails(id)).map((row) => row.order)).toEqual(messages.map((_, i) => i + 1));
    expect(spy.batches).toEqual([1 + 15]);
  });

  test("ONCE ignores the client's repeatUntil and day fields and keeps its date", async () => {
    const id = await createOk(protocolBody([text(1, { repeatType: "ONCE", repeatUntil: "N_TIMES", dayOfWeek: 3, dayOfMonth: 5, repeatValue: "2026-12-01" })]));

    expect(await liveDetails(id)).toMatchObject([{ repeat_type: "ONCE", repeat_until: "PROTOCOL_EXPIRY", day_of_week: null, day_of_month: null, repeat_value: "2026-12-01" }]);
  });

  test("ONCE needs neither repeatUntil nor a date", async () => {
    const id = await createOk(protocolBody([{ order: 1, messageType: "TEXT", content: "hi", repeatType: "ONCE", sendTime: "08:05" }]));

    expect(await liveDetails(id)).toMatchObject([{ repeat_until: "PROTOCOL_EXPIRY", repeat_value: null, send_time: "08:05" }]);
  });

  test("stores NULL for the day fields and value that a message does not use, and keeps the ones it does", async () => {
    const id = await createOk(
      protocolBody([
        text(1, { repeatType: "DAILY", dayOfWeek: 2, dayOfMonth: 3, repeatValue: "7" }),
        text(2, { repeatType: "WEEKLY", dayOfWeek: 4, dayOfMonth: 9 }),
        text(3, { repeatType: "MONTHLY", dayOfWeek: 1, dayOfMonth: 31, repeatUntil: "N_TIMES", repeatValue: "5" }),
        text(4, { repeatType: "DAILY", repeatUntil: "CUSTOM_DATE", repeatValue: "2026-12-31T10:00:00+07:00" }),
      ]),
    );

    expect(await liveDetails(id)).toMatchObject([
      { day_of_week: null, day_of_month: null, repeat_value: null },
      { day_of_week: 4, day_of_month: null, repeat_value: null },
      { day_of_week: null, day_of_month: 31, repeat_until: "N_TIMES", repeat_value: "5" },
      { repeat_until: "CUSTOM_DATE", repeat_value: "2026-12-31T10:00:00+07:00" },
    ]);
  });

  test("a VIDEO keeps the preview key the client gave and an IMAGE keeps its key", async () => {
    const video = stored(`org-a/${uuid(1)}.mp4`, 5 * MB);
    const preview = stored(`org-a/${uuid(2)}.jpg`, MB);
    const image = stored(`org-a/${uuid(3)}.png`);

    const id = await createOk(protocolBody([text(1, { messageType: "VIDEO", content: video, previewUrl: preview }), text(2, { messageType: "IMAGE", content: image })]));

    expect(await liveDetails(id)).toMatchObject([
      { message_type: "VIDEO", content: video, preview_url: preview, alt_text: null },
      { message_type: "IMAGE", content: image, preview_url: null },
    ]);
  });

  test("a FLEX message keeps its alt text", async () => {
    const id = await createOk(protocolBody([text(1, { messageType: "FLEX", content: '{"type":"bubble"}', altText: "Exercise card" })]));

    expect(await liveDetails(id)).toMatchObject([{ message_type: "FLEX", content: '{"type":"bubble"}', alt_text: "Exercise card" }]);
  });

  const invalid: { name: string; message: () => Message; reason: string }[] = [
    { name: "a WEEKLY message without dayOfWeek", message: () => text(1, { repeatType: "WEEKLY" }), reason: "schedule_invalid" },
    { name: "a WEEKLY message with dayOfWeek 7", message: () => text(1, { repeatType: "WEEKLY", dayOfWeek: 7 }), reason: "schedule_invalid" },
    { name: "a MONTHLY message with dayOfMonth 32", message: () => text(1, { repeatType: "MONTHLY", dayOfMonth: 32 }), reason: "schedule_invalid" },
    { name: "a MONTHLY message without dayOfMonth", message: () => text(1, { repeatType: "MONTHLY" }), reason: "schedule_invalid" },
    { name: "a DAILY message without repeatUntil", message: () => ({ order: 1, messageType: "TEXT", content: "x", repeatType: "DAILY", sendTime: "09:00" }), reason: "repeat_until_required" },
    { name: "N_TIMES without a value", message: () => text(1, { repeatUntil: "N_TIMES" }), reason: "schedule_invalid" },
    { name: "N_TIMES with value 0", message: () => text(1, { repeatUntil: "N_TIMES", repeatValue: "0" }), reason: "schedule_invalid" },
    { name: "CUSTOM_DATE with a plain date instead of an instant", message: () => text(1, { repeatUntil: "CUSTOM_DATE", repeatValue: "2026-12-01" }), reason: "schedule_invalid" },
    { name: "a send time of 25:00", message: () => text(1, { sendTime: "25:00" }), reason: "schedule_invalid" },
    { name: "a send time without a leading zero", message: () => text(1, { sendTime: "9:00" }), reason: "schedule_invalid" },
    { name: "a ONCE date that does not exist", message: () => text(1, { repeatType: "ONCE", repeatValue: "2026-02-30" }), reason: "schedule_invalid" },
    { name: "TEXT with empty content", message: () => text(1, { content: "" }), reason: "content_invalid" },
    { name: "TEXT with 5001 characters", message: () => text(1, { content: "a".repeat(5001) }), reason: "content_invalid" },
    { name: "a VIDEO without a preview", message: () => text(1, { messageType: "VIDEO", content: stored(`org-a/${uuid(1)}.mp4`) }), reason: "preview_required" },
    { name: "an IMAGE with a preview", message: () => text(1, { messageType: "IMAGE", content: stored(`org-a/${uuid(1)}.png`), previewUrl: stored(`org-a/${uuid(2)}.png`) }), reason: "preview_not_allowed" },
    { name: "TEXT with a preview", message: () => text(1, { previewUrl: stored(`org-a/${uuid(2)}.png`) }), reason: "preview_not_allowed" },
    { name: "a FLEX message without alt text", message: () => text(1, { messageType: "FLEX", content: "{}" }), reason: "alt_text_required" },
    { name: "a FLEX message with empty alt text", message: () => text(1, { messageType: "FLEX", content: "{}", altText: "" }), reason: "alt_text_required" },
    { name: "TEXT with alt text", message: () => text(1, { altText: "x" }), reason: "alt_text_not_allowed" },
    { name: "an IMAGE content that is an https URL", message: () => text(1, { messageType: "IMAGE", content: "https://cdn.test/a.png" }), reason: "upload_key_invalid" },
    { name: "an IMAGE key with an mp4 extension", message: () => text(1, { messageType: "IMAGE", content: stored(`org-a/${uuid(1)}.mp4`) }), reason: "upload_key_invalid" },
    { name: "a VIDEO key with a png extension", message: () => text(1, { messageType: "VIDEO", content: stored(`org-a/${uuid(1)}.png`), previewUrl: stored(`org-a/${uuid(2)}.png`) }), reason: "upload_key_invalid" },
    { name: "a VIDEO preview with an mp4 extension", message: () => text(1, { messageType: "VIDEO", content: stored(`org-a/${uuid(1)}.mp4`), previewUrl: stored(`org-a/${uuid(2)}.mp4`) }), reason: "upload_key_invalid" },
    { name: "a key whose name is not a uuid", message: () => text(1, { messageType: "IMAGE", content: stored("org-a/photo.png") }), reason: "upload_key_invalid" },
    { name: "a key with a path after the clinic prefix", message: () => text(1, { messageType: "IMAGE", content: stored(`org-a/x/${uuid(1)}.png`) }), reason: "upload_key_invalid" },
    { name: "a key of a clinic whose id merely starts with ours", message: () => text(1, { messageType: "IMAGE", content: stored(`org-a2/${uuid(1)}.png`) }), reason: "upload_key_invalid" },
    { name: "an IMAGE key whose object does not exist", message: () => text(1, { messageType: "IMAGE", content: `org-a/${uuid(9)}.png` }), reason: "upload_missing" },
    { name: "a VIDEO preview over 1 MB", message: () => text(1, { messageType: "VIDEO", content: stored(`org-a/${uuid(1)}.mp4`), previewUrl: stored(`org-a/${uuid(2)}.png`, MB + 1) }), reason: "preview_too_large" },
  ];
  for (const { name, message, reason } of invalid) {
    test(`refuses ${name} with ${reason} and writes nothing`, async () => {
      const response = await create(protocolBody([message()]));

      expect(await reasonOf(response)).toBe(reason);
      expect(await count("protocols")).toBe(0);
      expect(await count("protocol_details")).toBe(0);
    });
  }

  test("accepts a preview of exactly 1 MB", async () => {
    const content = stored(`org-a/${uuid(1)}.mp4`);
    const previewUrl = stored(`org-a/${uuid(2)}.png`, MB);

    await createOk(protocolBody([text(1, { messageType: "VIDEO", content, previewUrl })]));
  });

  test("refuses two messages with the same order", async () => {
    expect(await reasonOf(await create(protocolBody([text(1), text(1, { content: "other" })])))).toBe("order_duplicate");
  });

  test("another clinic's upload key is refused without asking the bucket about it", async () => {
    const theirs = stored(`org-b/${uuid(1)}.png`);

    const response = await create(protocolBody([text(1, { messageType: "IMAGE", content: theirs })]));

    expect(await reasonOf(response)).toBe("upload_key_invalid");
    expect(bucket.heads).toEqual([]);
  });

  test("a storage outage while checking an upload is a 503 and writes nothing", async () => {
    const key = `org-a/${uuid(1)}.png`;
    useBucket({ headFailure: "unavailable" });

    const response = await create(protocolBody([text(1, { messageType: "IMAGE", content: key })]));

    expect(response.status).toBe(503);
    expect(await count("protocols")).toBe(0);
  });

  const outOfBounds: { name: string; body: () => Record<string, unknown> }[] = [
    { name: "an empty name", body: () => protocolBody([text(1)], { name: "" }) },
    { name: "a blank name", body: () => protocolBody([text(1)], { name: "   " }) },
    { name: "a 201 character name", body: () => protocolBody([text(1)], { name: "a".repeat(201) }) },
    { name: "an empty condition", body: () => protocolBody([text(1)], { condition: "" }) },
    { name: "a 201 character condition", body: () => protocolBody([text(1)], { condition: "a".repeat(201) }) },
    { name: "a 2001 character description", body: () => protocolBody([text(1)], { description: "a".repeat(2001) }) },
    { name: "expiryDays 0", body: () => protocolBody([text(1)], { expiryDays: 0 }) },
    { name: "expiryDays 3651", body: () => protocolBody([text(1)], { expiryDays: 3651 }) },
    { name: "expiryDays 1.5", body: () => protocolBody([text(1)], { expiryDays: 1.5 }) },
    { name: "no messages", body: () => protocolBody([]) },
    { name: "101 messages", body: () => protocolBody(Array.from({ length: 101 }, (_, i) => text(i + 1))) },
    { name: "order 0", body: () => protocolBody([text(0)]) },
    { name: "order 1001", body: () => protocolBody([text(1001)]) },
    { name: "a fractional order", body: () => protocolBody([text(1.5)]) },
    { name: "an unknown message type", body: () => protocolBody([text(1, { messageType: "AUDIO" })]) },
    { name: "an unknown repeat type", body: () => protocolBody([text(1, { repeatType: "YEARLY" })]) },
    { name: "FLEX content over 50000 characters", body: () => protocolBody([text(1, { messageType: "FLEX", content: "a".repeat(50_001), altText: "x" })]) },
    { name: "alt text over 400 characters", body: () => protocolBody([text(1, { messageType: "FLEX", content: "{}", altText: "a".repeat(401) })]) },
    { name: "a missing name", body: () => ({ condition: "c", expiryDays: 1, messages: [text(1)] }) },
  ];
  for (const { name, body } of outOfBounds) {
    test(`refuses ${name} with 400 and writes nothing`, async () => {
      expect((await create(body())).status).toBe(400);
      expect(await count("protocols")).toBe(0);
    });
  }

  const echoes: { field: string; message: () => Message }[] = [
    { field: "messageType", message: () => text(1, { messageType: "SENTINEL-4f2a" }) },
    { field: "repeatType", message: () => text(1, { repeatType: "SENTINEL-4f2a" }) },
    { field: "repeatUntil", message: () => text(1, { repeatUntil: "SENTINEL-4f2a" }) },
    { field: "order", message: () => text(1, { order: "SENTINEL-4f2a" }) },
    { field: "dayOfWeek", message: () => text(1, { dayOfWeek: "SENTINEL-4f2a" }) },
  ];
  for (const { field, message } of echoes) {
    test(`a decode failure on ${field} does not repeat what the client sent`, async () => {
      const response = await create(protocolBody([message()]));

      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain("SENTINEL-4f2a");
    });
  }
});

describe("GET /protocols/:id", () => {
  test("answers 404 for an unknown protocol and for another clinic's protocol", async () => {
    const theirs = await createOk(protocolBody(), staffB);

    expect((await call("GET", "/protocols/nope", staffA)).status).toBe(404);
    expect((await call("GET", `/protocols/${theirs}`, staffA)).status).toBe(404);
  });

  test("answers 404 for an archived protocol", async () => {
    const id = await createOk();
    await exec(local.env.DB, "UPDATE protocols SET archived_at = 5 WHERE id = ?", id);

    expect((await call("GET", `/protocols/${id}`, staffA)).status).toBe(404);
  });

  test("shows only live messages", async () => {
    const id = await createOk(protocolBody([text(1), text(2)]));
    await exec(local.env.DB, 'UPDATE protocol_details SET removed_at = 9 WHERE protocol_id = ? AND "order" = 1', id);

    expect((await fetchProtocol(id)).messages).toMatchObject([{ order: 2 }]);
  });
});

describe("PUT /protocols/:id", () => {
  test("replaces the fields and the messages in one batch and keeps the old rows for the jobs that use them", async () => {
    const id = await createOk(protocolBody([text(1), text(2)]));
    const before = await liveDetails(id);
    const oldId = before[0]?.id ?? "";
    await exec(local.env.DB, "INSERT INTO users (id, organization_id, line_user_id, display_name, status, created_at) VALUES ('u1', 'org-a', 'U1', 'Nok', 'ACTIVE', 1)");
    await exec(local.env.DB, "INSERT INTO user_protocols (id, user_id, protocol_id, applied_at, expires_at, status) VALUES ('up1', 'u1', ?, 1, 2, 'ACTIVE')", id);
    await exec(local.env.DB, "INSERT INTO scheduled_jobs (id, user_protocol_id, detail_id, message_type, content, status, scheduled_at) VALUES ('j1', 'up1', ?, 'TEXT', 'snapshot', 'PENDING', 5)", oldId);
    const spy = spyOnD1(local.env.DB);
    call = callerFor(makeHandler({ ...local.env, DB: spy.db }, LineClientUnwired, bucket.layer));

    const response = await call("PUT", `/protocols/${id}`, staffA, protocolBody([text(1, { content: "new one" })], { name: "Renamed", condition: "Hip", description: null, expiryDays: 60 }));

    expect(response.status).toBe(204);
    expect(spy.batches).toEqual([3]);
    expect(spy.direct.filter((sql) => /^\s*(insert|update|delete)/i.test(sql))).toEqual([]);
    expect(await fetchProtocol(id)).toMatchObject({ name: "Renamed", condition: "Hip", description: null, expiryDays: 60, messages: [{ order: 1, content: "new one" }] });
    const all = await rows<{ id: string; removed_at: number | null }>(local.env.DB, "SELECT id, removed_at FROM protocol_details WHERE protocol_id = ?", id);
    expect(all.filter((row) => row.removed_at !== null).map((row) => row.id).sort()).toEqual(before.map((row) => row.id).sort());
    expect(all).toHaveLength(3);
    expect(await rows(local.env.DB, "SELECT detail_id, content FROM scheduled_jobs")).toEqual([{ detail_id: oldId, content: "snapshot" }]);
  });

  test("accepts the body GET returned and stores the same protocol again", async () => {
    const video = stored(`org-a/${uuid(1)}.mp4`);
    const preview = stored(`org-a/${uuid(2)}.png`);
    const image = stored(`org-a/${uuid(3)}.png`);
    const id = await createOk(
      protocolBody([
        text(1),
        text(2, { repeatType: "ONCE" }),
        text(3, { repeatType: "WEEKLY", dayOfWeek: 2, repeatUntil: "N_TIMES", repeatValue: "4" }),
        text(4, { repeatType: "MONTHLY", dayOfMonth: 15 }),
        text(5, { messageType: "VIDEO", content: video, previewUrl: preview }),
        text(6, { messageType: "FLEX", content: "{}", altText: "Alt" }),
        text(7, { messageType: "IMAGE", content: image }),
      ]),
    );
    const loaded = await fetchProtocol(id);
    const withoutIds = (view: ProtocolView) => ({ ...view, messages: view.messages.map(({ id: _id, ...rest }) => rest) });

    const response = await call("PUT", `/protocols/${id}`, staffA, loaded);

    expect(response.status).toBe(204);
    expect(withoutIds(await fetchProtocol(id))).toEqual(withoutIds(loaded));
  });

  test("replaces with 100 messages", async () => {
    const id = await createOk(protocolBody([text(1)]));
    const messages = Array.from({ length: 100 }, (_, i) => text(i + 1, { content: `m${i + 1}` }));

    const response = await call("PUT", `/protocols/${id}`, staffA, protocolBody(messages));

    expect(response.status).toBe(204);
    const live = await liveDetails(id);
    expect(live).toHaveLength(100);
    expect(live[99]?.content).toBe("m100");
  });

  test("an invalid body changes nothing", async () => {
    const id = await createOk(protocolBody([text(1)]));

    const response = await call("PUT", `/protocols/${id}`, staffA, protocolBody([text(1, { content: "" })], { name: "Changed" }));

    expect(await reasonOf(response)).toBe("content_invalid");
    expect(await fetchProtocol(id)).toMatchObject({ name: "Knee recovery", messages: [{ content: "message 1" }] });
  });

  test("answers 404 and writes nothing for an unknown, foreign or archived protocol", async () => {
    const theirs = await createOk(protocolBody(), staffB);
    const archived = await createOk();
    await exec(local.env.DB, "UPDATE protocols SET archived_at = 5 WHERE id = ?", archived);
    const detailsBefore = await count("protocol_details");

    for (const id of ["nope", theirs, archived]) {
      expect((await call("PUT", `/protocols/${id}`, staffA, protocolBody([text(1, { content: "x" })], { name: "Hacked" }))).status).toBe(404);
    }

    expect(await count("protocol_details")).toBe(detailsBefore);
    expect((await rows<{ name: string }>(local.env.DB, "SELECT name FROM protocols WHERE name = 'Hacked'")).length).toBe(0);
  });

  test("makes no bucket head call when the media is unchanged", async () => {
    const video = stored(`org-a/${uuid(1)}.mp4`);
    const preview = stored(`org-a/${uuid(2)}.png`);
    const image = stored(`org-a/${uuid(3)}.png`);
    const id = await createOk(protocolBody([text(1, { messageType: "VIDEO", content: video, previewUrl: preview }), text(2, { messageType: "IMAGE", content: image })]));
    bucket.heads.length = 0;

    const response = await call("PUT", `/protocols/${id}`, staffA, protocolBody([text(1, { messageType: "VIDEO", content: video, previewUrl: preview }), text(2, { messageType: "IMAGE", content: image, sendTime: "10:00" })]));

    expect(response.status).toBe(204);
    expect(bucket.heads).toEqual([]);
  });

  test("still size checks a live image key reused as a video preview", async () => {
    const image = stored(`org-a/${uuid(1)}.png`, 2 * MB);
    const video = stored(`org-a/${uuid(2)}.mp4`);
    const id = await createOk(protocolBody([text(1, { messageType: "IMAGE", content: image })]));

    const response = await call("PUT", `/protocols/${id}`, staffA, protocolBody([text(1, { messageType: "VIDEO", content: video, previewUrl: image })]));

    expect(await reasonOf(response)).toBe("preview_too_large");
  });

  test("still refuses a new key with no object", async () => {
    const image = stored(`org-a/${uuid(1)}.png`);
    const id = await createOk(protocolBody([text(1, { messageType: "IMAGE", content: image })]));

    const response = await call("PUT", `/protocols/${id}`, staffA, protocolBody([text(1, { messageType: "IMAGE", content: image }), text(2, { messageType: "IMAGE", content: `org-a/${uuid(9)}.png` })]));

    expect(await reasonOf(response)).toBe("upload_missing");
  });

  test("an archive that lands after the pre-read but before the batch changes nothing", async () => {
    const id = await createOk(protocolBody([text(1)]));
    const key = stored(`org-a/${uuid(1)}.png`);
    useBucket({ onHead: () => exec(local.env.DB, "UPDATE protocols SET archived_at = 5 WHERE id = ?", id) });
    stored(key);
    const detailsBefore = await count("protocol_details");

    const response = await call("PUT", `/protocols/${id}`, staffA, protocolBody([text(1, { messageType: "IMAGE", content: key })], { name: "Late edit" }));

    expect(response.status).toBe(404);
    expect(bucket.heads).toEqual([key]);
    expect(await count("protocol_details")).toBe(detailsBefore);
    expect(await liveDetails(id)).toMatchObject([{ content: "message 1" }]);
    expect(await rows(local.env.DB, "SELECT name, archived_at FROM protocols WHERE id = ?", id)).toEqual([{ name: "Knee recovery", archived_at: 5 }]);
  });
});

describe("legacy https media", () => {
  const LEGACY_VIDEO = "https://legacy.test/v.mp4";
  const LEGACY_PREVIEW = "https://legacy.test/p.jpg";

  async function migratedProtocol(): Promise<string> {
    const id = await createOk();
    await exec(local.env.DB, "UPDATE protocol_details SET removed_at = 1 WHERE protocol_id = ?", id);
    await exec(
      local.env.DB,
      "INSERT INTO protocol_details (id, protocol_id, \"order\", message_type, content, repeat_type, send_time, repeat_until, preview_url) VALUES ('legacy-detail', ?, 1, 'VIDEO', ?, 'DAILY', '09:00', 'PROTOCOL_EXPIRY', ?)",
      id,
      LEGACY_VIDEO,
      LEGACY_PREVIEW,
    );
    bucket.heads.length = 0;
    return id;
  }

  const video = (content: string, previewUrl: string, over: Message = {}) => text(1, { messageType: "VIDEO", content, previewUrl, ...over });

  test("an update keeps the https URLs the protocol already stores, without asking the bucket", async () => {
    const id = await migratedProtocol();

    const response = await call("PUT", `/protocols/${id}`, staffA, protocolBody([video(LEGACY_VIDEO, LEGACY_PREVIEW, { sendTime: "10:00" })]));

    expect(response.status).toBe(204);
    expect(bucket.heads).toEqual([]);
    expect(await liveDetails(id)).toMatchObject([{ content: LEGACY_VIDEO, preview_url: LEGACY_PREVIEW, send_time: "10:00" }]);
  });

  test.each([
    ["an https URL the protocol does not store", "https://legacy.test/other.mp4", LEGACY_PREVIEW],
    ["a stored preview URL used as the content", LEGACY_PREVIEW, LEGACY_PREVIEW],
    ["a stored content URL used as the preview", LEGACY_VIDEO, LEGACY_VIDEO],
  ])("refuses %s", async (_name, content, previewUrl) => {
    const id = await migratedProtocol();
    const response = await call("PUT", `/protocols/${id}`, staffA, protocolBody([video(content, previewUrl)]));
    expect(await reasonOf(response)).toBe("upload_key_invalid");
  });

  test("a new protocol cannot use an https URL", async () => {
    expect(await reasonOf(await create(protocolBody([video(LEGACY_VIDEO, LEGACY_PREVIEW)])))).toBe("upload_key_invalid");
  });
});

describe("POST /protocols/:id/archive", () => {
  test("an ADMIN archives, and the protocol disappears from reads", async () => {
    const id = await createOk();

    const response = await call("POST", `/protocols/${id}/archive`, adminA);

    expect(response.status).toBe(204);
    const [row] = await rows<{ archived_at: number | null }>(local.env.DB, "SELECT archived_at FROM protocols WHERE id = ?", id);
    expect(row?.archived_at).toBeGreaterThan(1_700_000_000_000);
    expect((await call("GET", `/protocols/${id}`, adminA)).status).toBe(404);
  });

  test("STAFF cannot archive", async () => {
    const id = await createOk();

    expect((await call("POST", `/protocols/${id}/archive`, staffA)).status).toBe(403);
    expect(await rows(local.env.DB, "SELECT archived_at FROM protocols WHERE id = ?", id)).toEqual([{ archived_at: null }]);
  });

  test("refuses a request without a session", async () => {
    expect((await call("POST", "/protocols/x/archive")).status).toBe(401);
  });

  test("a second archive succeeds and keeps the first archived_at", async () => {
    const id = await createOk();
    await exec(local.env.DB, "UPDATE protocols SET archived_at = 111 WHERE id = ?", id);

    expect((await call("POST", `/protocols/${id}/archive`, adminA)).status).toBe(204);
    expect(await rows(local.env.DB, "SELECT archived_at FROM protocols WHERE id = ?", id)).toEqual([{ archived_at: 111 }]);
  });

  test("answers 404 for an unknown protocol and leaves another clinic's protocol alone", async () => {
    const theirs = await createOk(protocolBody(), staffB);

    expect((await call("POST", "/protocols/nope/archive", adminA)).status).toBe(404);
    expect((await call("POST", `/protocols/${theirs}/archive`, adminA)).status).toBe(404);
    expect(await rows(local.env.DB, "SELECT archived_at FROM protocols WHERE id = ?", theirs)).toEqual([{ archived_at: null }]);
  });
});

describe("DELETE /protocols/:id", () => {
  test("there is no delete route: an ADMIN's request deletes nothing", async () => {
    const id = await createOk();

    const response = await call("DELETE", `/protocols/${id}`, adminA);

    expect(response.status).toBe(404);
    expect(await count("protocols")).toBe(1);
    expect(await count("protocol_details")).toBe(1);
  });
});

type ListItem = { id: string; name: string; condition: string; expiryDays: number; messageCount: number; patientCount: number; createdAt: number };

async function seedProtocol(id: string, over: { org?: string; name?: string; condition?: string; createdAt?: number; archivedAt?: number | null } = {}): Promise<void> {
  await exec(
    local.env.DB,
    "INSERT INTO protocols (id, organization_id, name, condition, expiry_days, archived_at, created_at) VALUES (?, ?, ?, ?, 30, ?, ?)",
    id,
    over.org ?? "org-a",
    over.name ?? id,
    over.condition ?? "General",
    over.archivedAt ?? null,
    over.createdAt ?? 1000,
  );
}

async function seedDetail(id: string, protocolId: string, removedAt: number | null = null): Promise<void> {
  await exec(
    local.env.DB,
    "INSERT INTO protocol_details (id, protocol_id, \"order\", message_type, content, repeat_type, send_time, repeat_until, removed_at) VALUES (?, ?, 1, 'TEXT', 'x', 'DAILY', '09:00', 'PROTOCOL_EXPIRY', ?)",
    id,
    protocolId,
    removedAt,
  );
}

async function seedApplied(id: string, userId: string, protocolId: string, status: string): Promise<void> {
  await exec(local.env.DB, "INSERT OR IGNORE INTO users (id, organization_id, line_user_id, display_name, status, created_at) VALUES (?, 'org-a', ?, ?, 'ACTIVE', 1)", userId, `U-${userId}`, userId);
  await exec(local.env.DB, "INSERT INTO user_protocols (id, user_id, protocol_id, applied_at, expires_at, status) VALUES (?, ?, ?, 1, 2, ?)", id, userId, protocolId, status);
}

async function list(query = "", cookie = staffA): Promise<ListItem[]> {
  const response = await call("GET", `/protocols${query}`, cookie);
  expect(response.status).toBe(200);
  return (await response.json()) as ListItem[];
}

const names = (items: ListItem[]) => items.map((item) => item.name);

describe("GET /protocols", () => {
  test("refuses a request without a session", async () => {
    expect((await call("GET", "/protocols")).status).toBe(401);
  });

  test("an empty clinic gets an empty list", async () => {
    expect(await list()).toEqual([]);
  });

  test("lists newest first with the duration, live message count and distinct active patient count", async () => {
    await seedProtocol("p1", { name: "Older", createdAt: 1 });
    await seedProtocol("p2", { name: "Newer", createdAt: 2, condition: "Hip" });
    await seedDetail("d1", "p1");
    await seedDetail("d2", "p1");
    await seedDetail("d3", "p1", 99);
    await seedApplied("a1", "u1", "p1", "ACTIVE");
    await seedApplied("a2", "u1", "p1", "ACTIVE");
    await seedApplied("a3", "u2", "p1", "ACTIVE");
    await seedApplied("a4", "u3", "p1", "COMPLETED");
    await seedApplied("a5", "u4", "p1", "CANCELLED");

    expect(await list()).toEqual([
      { id: "p2", name: "Newer", condition: "Hip", expiryDays: 30, messageCount: 0, patientCount: 0, createdAt: 2 },
      { id: "p1", name: "Older", condition: "General", expiryDays: 30, messageCount: 2, patientCount: 2, createdAt: 1 },
    ]);
  });

  test("search matches the name or the condition, ignoring case, and treats % as a plain character", async () => {
    await seedProtocol("p1", { name: "Knee Recovery", condition: "Surgery" });
    await seedProtocol("p2", { name: "Plan", condition: "back PAIN" });
    await seedProtocol("p3", { name: "100% plan", condition: "Other" });

    expect(names(await list("?search=KNEE"))).toEqual(["Knee Recovery"]);
    expect(names(await list("?search=pain"))).toEqual(["Plan"]);
    expect(names(await list("?search=%25"))).toEqual(["100% plan"]);
    expect(await list("?search=zzz")).toEqual([]);
  });

  test("search finds Thai text", async () => {
    await seedProtocol("p1", { name: "ฟื้นฟูเข่า" });
    await seedProtocol("p2", { name: "x" });

    expect(names(await list(`?search=${encodeURIComponent("เข่า")}`))).toEqual(["ฟื้นฟูเข่า"]);
  });

  test("condition filters by exact value and combines with search", async () => {
    await seedProtocol("p1", { name: "Alpha", condition: "Knee", createdAt: 3 });
    await seedProtocol("p2", { name: "Beta", condition: "Knee surgery", createdAt: 2 });
    await seedProtocol("p3", { name: "Alpha two", condition: "knee", createdAt: 1 });

    expect(names(await list("?condition=Knee"))).toEqual(["Alpha"]);
    expect(names(await list("?condition=Knee&search=beta"))).toEqual([]);
    expect(names(await list("?condition=Knee&search=alp"))).toEqual(["Alpha"]);
  });

  test("leaves out archived protocols and other clinics' protocols", async () => {
    await seedProtocol("p1", { name: "Mine" });
    await seedProtocol("p2", { name: "Archived", archivedAt: 5 });
    await seedProtocol("p3", { name: "Theirs", org: "org-b" });

    expect(names(await list())).toEqual(["Mine"]);
    expect(names(await list("", staffB))).toEqual(["Theirs"]);
  });
});

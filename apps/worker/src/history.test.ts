import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { makeFakeBucket } from "./fake-bucket.ts";
import { openLocalWorkerEnv, type LocalWorkerEnv } from "./local-d1.ts";
import { Clock, LineClientUnwired } from "./services.ts";
import { callerFor, exec, rows, seedApplication, seedJob, seedOrg, seedProtocol, seedStaff, seedUser, type Caller } from "./test-support.ts";
import { makeHandler } from "./worker.ts";

// 2026-12-01 10:00 in Asia/Bangkok.
const NOW = 1_796_094_000_000;
const DAY = 86_400_000;
const HOUR = 3_600_000;
// Bangkok midnight that starts 2026-12-01, and the one that ends it.
const BKK_START = 1_796_058_000_000;
const BKK_END = 1_796_144_400_000;

let local: LocalWorkerEnv;
let call: Caller;
let staffA: string;
let adminA: string;

const fixedClock = Layer.succeed(Clock, { nowMs: Effect.succeed(NOW) });

function useEnv(env: Env): void {
  call = callerFor(makeHandler(env, LineClientUnwired, makeFakeBucket().layer, fixedClock));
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
  adminA = await seedStaff(db, "org-a", "admin-a", "ADMIN");
  await seedUser(db, "org-a", "patient-a", { customName: "Somchai" });
  await seedUser(db, "org-b", "patient-b");
  await seedProtocol(db, "org-a", "knee", { name: "Knee" });
  await seedProtocol(db, "org-a", "back", { name: "Back" });
  await seedProtocol(db, "org-b", "protocol-b");
  useEnv(local.env);
});

type Row = Record<string, unknown>;
type Page = { items: Row[]; nextCursor: string | null };
type Detail = {
  patient: Row;
  historyCount: number;
  applications: Row[];
  history: Page;
};

const ids = (items: Row[]) => items.map((item) => item["jobId"]);

async function history(query = "", cookie = staffA): Promise<Page> {
  const response = await call("GET", `/patients/patient-a/history${query}`, cookie);
  expect(response.status).toBe(200);
  return (await response.json()) as Page;
}

const failingBatch = () =>
  new Proxy(local.env.DB, {
    get(inner, property) {
      const value: unknown = Reflect.get(inner, property);
      if (typeof value !== "function") return value;
      if (property === "batch") return () => Promise.reject(new Error("down"));
      return value.bind(inner);
    },
  });

describe("GET /patients/:id", () => {
  async function seedApplications(): Promise<void> {
    const db = local.env.DB;
    // Applied on Nov 29, expires on Dec 9: ten local days, and today is the third.
    await seedApplication(db, "app-1", "patient-a", "knee", { appliedAt: BKK_START - 2 * DAY + 8 * HOUR, expiresAt: BKK_START + 8 * DAY + 9 * HOUR });
    // Ended long ago: the day stops at the duration.
    await seedApplication(db, "app-2", "patient-a", "back", { status: "COMPLETED", appliedAt: BKK_START - 10 * DAY, expiresAt: BKK_START - 1 });
    // Less than a local day: one day long, on day one.
    await seedApplication(db, "app-3", "patient-a", "knee", { appliedAt: NOW, expiresAt: NOW + HOUR });
    await seedJob(db, "j-a1-past", "app-1", NOW - HOUR);
    await seedJob(db, "j-a1-skip", "app-1", NOW, { status: "SKIPPED" });
    await seedJob(db, "j-a1-sent", "app-1", NOW + HOUR, { status: "SENT" });
    await seedJob(db, "j-a1-next", "app-1", NOW + 2 * HOUR);
    await seedJob(db, "j-a1-queued", "app-1", NOW + 3 * HOUR, { status: "QUEUED" });
    await seedJob(db, "j-a2-pending", "app-2", NOW + HOUR);
    await seedJob(db, "j-a3-now", "app-3", NOW);
    await seedJob(db, "j-tomorrow", "app-1", BKK_END);
  }

  test("returns the patient, every application with its day and next send, and the first history page", async () => {
    await seedApplications();

    const response = await call("GET", "/patients/patient-a", staffA);

    expect(response.status).toBe(200);
    const body = (await response.json()) as Detail;
    expect(body.patient).toEqual({ id: "patient-a", displayName: "Line patient-a", pictureUrl: null, customName: "Somchai", status: "ACTIVE", createdAt: 1000 });
    expect(body.applications).toEqual([
      { id: "app-3", protocolId: "knee", protocolName: "Knee", status: "ACTIVE", appliedAt: NOW, expiresAt: NOW + HOUR, day: 1, durationDays: 1, nextSendAt: NOW },
      {
        id: "app-1",
        protocolId: "knee",
        protocolName: "Knee",
        status: "ACTIVE",
        appliedAt: BKK_START - 2 * DAY + 8 * HOUR,
        expiresAt: BKK_START + 8 * DAY + 9 * HOUR,
        day: 3,
        durationDays: 10,
        nextSendAt: NOW + 2 * HOUR,
      },
      { id: "app-2", protocolId: "back", protocolName: "Back", status: "COMPLETED", appliedAt: BKK_START - 10 * DAY, expiresAt: BKK_START - 1, day: 9, durationDays: 9, nextSendAt: null },
    ]);
    expect(ids(body.history.items)).toEqual(["j-a1-queued", "j-a1-next", "j-a2-pending", "j-a1-sent", "j-a3-now", "j-a1-skip", "j-a1-past"]);
    expect(body.history.nextCursor).toBeNull();
    expect(body.historyCount).toBe(7);
  });

  test("historyCount counts every reachable job of the patient, not the first page", async () => {
    const db = local.env.DB;
    await seedApplication(db, "app-a", "patient-a", "knee");
    await seedApplication(db, "app-b", "patient-b", "protocol-b");
    await seedUser(db, "org-a", "patient-a2");
    await seedApplication(db, "app-a2", "patient-a2", "knee");
    await seedJob(db, "j-a2", "app-a2", NOW);
    for (let n = 0; n < 25; n += 1) await seedJob(db, `j-a-${n}`, "app-a", NOW - n * HOUR);
    await seedJob(db, "j-a-future", "app-a", BKK_END);
    await seedJob(db, "j-b", "app-b", NOW);

    const body = (await (await call("GET", "/patients/patient-a", staffA)).json()) as Detail;

    expect(body.historyCount).toBe(25);
    expect(body.history.items).toHaveLength(20);
  });

  test("a cancelled application has no next send even with a pending job", async () => {
    await seedApplication(local.env.DB, "app-1", "patient-a", "knee", { status: "CANCELLED", appliedAt: NOW - DAY });
    await seedJob(local.env.DB, "j-1", "app-1", NOW + HOUR);

    const body = (await (await call("GET", "/patients/patient-a", staffA)).json()) as Detail;

    expect(body.applications.map((application) => application["nextSendAt"])).toEqual([null]);
  });

  test("a patient with nothing applied has empty lists", async () => {
    const body = (await (await call("GET", "/patients/patient-a", staffA)).json()) as Detail;

    expect(body.applications).toEqual([]);
    expect(body.history).toEqual({ items: [], nextCursor: null });
    expect(body.historyCount).toBe(0);
  });

  test("an unknown patient and another clinic's patient are both 404", async () => {
    for (const id of ["nobody", "patient-b"]) {
      const response = await call("GET", `/patients/${id}`, staffA);
      expect(response.status).toBe(404);
      expect(((await response.json()) as { _tag: string })._tag).toBe("PatientNotFound");
    }
  });

  test("ADMIN and STAFF can read, and no session is a 401", async () => {
    expect((await call("GET", "/patients/patient-a", adminA)).status).toBe(200);
    expect((await call("GET", "/patients/patient-a", staffA)).status).toBe(200);
    expect((await call("GET", "/patients/patient-a")).status).toBe(401);
  });

  test("a database failure is a 503 and writes nothing", async () => {
    await seedApplications();
    const before = await rows(local.env.DB, "SELECT * FROM scheduled_jobs");
    useEnv({ ...local.env, DB: failingBatch() });

    const response = await call("GET", "/patients/patient-a", staffA);

    expect(response.status).toBe(503);
    expect(((await response.json()) as { _tag: string })._tag).toBe("DatabaseUnavailable");
    expect(await rows(local.env.DB, "SELECT * FROM scheduled_jobs")).toEqual(before);
  });
});

describe("GET /patients/:id/history", () => {
  beforeEach(async () => {
    await seedApplication(local.env.DB, "app-1", "patient-a", "knee");
    await seedApplication(local.env.DB, "app-2", "patient-a", "back");
  });

  test("an item is the job snapshot, and only a FAILED item carries an error", async () => {
    const db = local.env.DB;
    await exec(db, "UPDATE protocol_details SET content = 'edited template'");
    await seedJob(db, "failed", "app-1", NOW - 2 * HOUR, { status: "FAILED", messageType: "VIDEO", content: "org-a/video.mp4", previewUrl: "org-a/preview.jpg", lastError: "LINE 400" });
    await seedJob(db, "queued", "app-2", NOW - HOUR, { status: "QUEUED", lastError: "sending", messageType: "FLEX", content: "flex json", altText: "Alt" });
    await seedJob(db, "sent", "app-1", NOW - 3 * HOUR, { status: "SENT", sentAt: NOW - 3 * HOUR + 4000 });

    const page = await history();

    expect(page.items).toEqual([
      {
        jobId: "queued",
        scheduledAt: NOW - HOUR,
        sentAt: null,
        protocolId: "back",
        protocolName: "Back",
        messageType: "FLEX",
        content: "flex json",
        previewUrl: null,
        altText: "Alt",
        status: "QUEUED",
        lastError: null,
      },
      {
        jobId: "failed",
        scheduledAt: NOW - 2 * HOUR,
        sentAt: null,
        protocolId: "knee",
        protocolName: "Knee",
        messageType: "VIDEO",
        content: "org-a/video.mp4",
        previewUrl: "org-a/preview.jpg",
        altText: null,
        status: "FAILED",
        lastError: "LINE 400",
      },
      {
        jobId: "sent",
        scheduledAt: NOW - 3 * HOUR,
        sentAt: NOW - 3 * HOUR + 4000,
        protocolId: "knee",
        protocolName: "Knee",
        messageType: "TEXT",
        content: "snapshot sent",
        previewUrl: null,
        altText: null,
        status: "SENT",
        lastError: null,
      },
    ]);
  });

  test("filters by status, and SKIPPED rows are visible and filterable", async () => {
    const db = local.env.DB;
    await seedJob(db, "sent", "app-1", NOW - 4 * HOUR, { status: "SENT" });
    await seedJob(db, "skipped", "app-1", NOW - 3 * HOUR, { status: "SKIPPED" });
    await seedJob(db, "failed", "app-1", NOW - 2 * HOUR, { status: "FAILED" });
    await seedJob(db, "pending", "app-1", NOW - HOUR);

    expect(ids((await history()).items)).toEqual(["pending", "failed", "skipped", "sent"]);
    expect(ids((await history("?status=SKIPPED")).items)).toEqual(["skipped"]);
    expect(ids((await history("?status=FAILED")).items)).toEqual(["failed"]);
  });

  test("filters by protocol, and another clinic's protocol gives an empty page", async () => {
    const db = local.env.DB;
    await seedJob(db, "knee-job", "app-1", NOW - 2 * HOUR);
    await seedJob(db, "back-job", "app-2", NOW - HOUR);

    expect(ids((await history("?protocolId=knee")).items)).toEqual(["knee-job"]);
    expect(ids((await history("?protocolId=back")).items)).toEqual(["back-job"]);
    expect(await history("?protocolId=protocol-b")).toEqual({ items: [], nextCursor: null });
  });

  test("ranges start at the clinic-local day, and tomorrow is never included", async () => {
    const db = local.env.DB;
    await seedJob(db, "before-all", "app-1", BKK_START - 29 * DAY - 1);
    await seedJob(db, "start-30d", "app-1", BKK_START - 29 * DAY);
    await seedJob(db, "before-7d", "app-1", BKK_START - 6 * DAY - 1);
    await seedJob(db, "start-7d", "app-1", BKK_START - 6 * DAY);
    await seedJob(db, "last-instant", "app-1", BKK_END - 1);
    await seedJob(db, "tomorrow", "app-1", BKK_END);

    expect(ids((await history("?range=7d")).items)).toEqual(["last-instant", "start-7d"]);
    expect(ids((await history("?range=30d")).items)).toEqual(["last-instant", "start-7d", "before-7d", "start-30d"]);
    expect(ids((await history("?range=all")).items)).toEqual(["last-instant", "start-7d", "before-7d", "start-30d", "before-all"]);
    expect(ids((await history()).items)).toEqual(["last-instant", "start-7d", "before-7d", "start-30d", "before-all"]);
  });

  test("pages through jobs that share one scheduled time without a duplicate or a gap", async () => {
    const db = local.env.DB;
    const shared = NOW - DAY;
    await seedJob(db, "p-0", "app-1", shared - 1);
    await seedJob(db, "p-1", "app-1", shared);
    await seedJob(db, "p-2", "app-2", shared);
    await seedJob(db, "p-3", "app-1", shared);
    await seedJob(db, "p-4", "app-1", shared + 1);

    const first = await history("?limit=2");
    const second = await history(`?limit=2&cursor=${first.nextCursor}`);
    const third = await history(`?limit=2&cursor=${second.nextCursor}`);

    expect(ids(first.items)).toEqual(["p-4", "p-3"]);
    expect(first.nextCursor).toBe(`${shared}_p-3`);
    expect(ids(second.items)).toEqual(["p-2", "p-1"]);
    expect(second.nextCursor).toBe(`${shared}_p-1`);
    expect(ids(third.items)).toEqual(["p-0"]);
    expect(third.nextCursor).toBeNull();
  });

  test("the detail page and the history default both hold 20 items, and the cursor reaches the one left", async () => {
    const db = local.env.DB;
    for (let n = 1; n <= 21; n++) await seedJob(db, `j-${String(n).padStart(2, "0")}`, "app-1", NOW - n * HOUR);
    const newest20 = Array.from({ length: 20 }, (_, i) => `j-${String(i + 1).padStart(2, "0")}`);

    const detailResponse = await call("GET", "/patients/patient-a", staffA);
    expect(detailResponse.status).toBe(200);
    const detail = (await detailResponse.json()) as Detail;
    const defaulted = await history();
    const rest = await history(`?cursor=${detail.history.nextCursor}`);

    expect(ids(detail.history.items)).toEqual(newest20);
    expect(detail.history.nextCursor).toBe(`${NOW - 20 * HOUR}_j-20`);
    expect(ids(defaulted.items)).toEqual(newest20);
    expect(ids(rest.items)).toEqual(["j-21"]);
    expect(rest.nextCursor).toBeNull();
  });

  test("a page that ends exactly at the last row has no next cursor", async () => {
    await seedJob(local.env.DB, "only-1", "app-1", NOW - 2 * HOUR);
    await seedJob(local.env.DB, "only-2", "app-1", NOW - HOUR);

    expect(await history("?limit=2")).toMatchObject({ nextCursor: null });
  });

  test("refuses a bad status, range, limit or cursor with a 400", async () => {
    for (const query of ["?status=BOGUS", "?range=1y", "?limit=0", "?limit=101", "?limit=abc", "?cursor=garbage", "?cursor=12_", "?cursor=abc_x", "?cursor=_job"]) {
      const response = await call("GET", `/patients/patient-a/history${query}`, staffA);
      expect({ query, status: response.status }).toEqual({ query, status: 400 });
    }
  });

  test("an unknown patient and another clinic's patient are both 404", async () => {
    for (const id of ["nobody", "patient-b"]) {
      const response = await call("GET", `/patients/${id}/history`, staffA);
      expect(response.status).toBe(404);
      expect(((await response.json()) as { _tag: string })._tag).toBe("PatientNotFound");
    }
  });

  test("never shows a job whose protocol belongs to another clinic", async () => {
    await seedApplication(local.env.DB, "mixed", "patient-a", "protocol-b");
    await seedJob(local.env.DB, "mixed-job", "mixed", NOW - HOUR);

    expect((await history()).items).toEqual([]);
  });

  test("ADMIN and STAFF can read, and no session is a 401", async () => {
    expect((await call("GET", "/patients/patient-a/history", adminA)).status).toBe(200);
    expect((await call("GET", "/patients/patient-a/history", staffA)).status).toBe(200);
    expect((await call("GET", "/patients/patient-a/history")).status).toBe(401);
  });

  test("a database failure is a 503 and writes nothing", async () => {
    await seedJob(local.env.DB, "job", "app-1", NOW - HOUR);
    const before = await rows(local.env.DB, "SELECT * FROM scheduled_jobs");
    useEnv({ ...local.env, DB: failingBatch() });

    const response = await call("GET", "/patients/patient-a/history", staffA);

    expect(response.status).toBe(503);
    expect(((await response.json()) as { _tag: string })._tag).toBe("DatabaseUnavailable");
    expect(await rows(local.env.DB, "SELECT * FROM scheduled_jobs")).toEqual(before);
  });
});

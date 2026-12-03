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
// Tokyo midnight that starts 2026-12-01, and the one that ends it.
const TOKYO_START = 1_796_050_800_000;
const TOKYO_END = 1_796_137_200_000;

let local: LocalWorkerEnv;
let call: Caller;
let staffA: string;
let adminA: string;
let staffB: string;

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
  staffB = await seedStaff(db, "org-b", "staff-b", "STAFF");
  useEnv(local.env);
});

type Row = Record<string, unknown>;
type Dashboard = {
  activePatients: number;
  activePatientsWithoutName: number;
  protocolsInUse: number;
  activeApplications: number;
  today: { sent: number; pending: number; failed: number; total: number };
  successRate7d: { rate: number | null; sent: number; failed: number };
  upcoming: Row[];
  sent: Row[];
  failed: Row[];
  recentCompleted: Row[];
  lineTokenRejected: boolean;
};

async function dashboard(cookie = staffA): Promise<Dashboard> {
  const response = await call("GET", "/dashboard", cookie);
  expect(response.status).toBe(200);
  return (await response.json()) as Dashboard;
}

const ids = (list: Row[]) => list.map((row) => row["jobId"]);

/** One ACTIVE patient with one ACTIVE application, ready for jobs. */
async function seedApp(orgId = "org-a", suffix = "a"): Promise<void> {
  await seedUser(local.env.DB, orgId, `patient-${suffix}`, { customName: `Name ${suffix}` });
  await seedProtocol(local.env.DB, orgId, `protocol-${suffix}`, { name: `Protocol ${suffix}` });
  await seedApplication(local.env.DB, `app-${suffix}`, `patient-${suffix}`, `protocol-${suffix}`);
}

describe("GET /dashboard", () => {
  test("an empty clinic is a 200 with zeros, empty lists and no rate", async () => {
    expect(await dashboard()).toEqual({
      activePatients: 0,
      activePatientsWithoutName: 0,
      protocolsInUse: 0,
      activeApplications: 0,
      today: { sent: 0, pending: 0, failed: 0, total: 0 },
      successRate7d: { rate: null, sent: 0, failed: 0 },
      upcoming: [],
      sent: [],
      failed: [],
      recentCompleted: [],
      lineTokenRejected: false,
    });
  });

  test("counts patients, and protocols in use differ from active applications", async () => {
    const db = local.env.DB;
    await seedUser(db, "org-a", "p1", { customName: "Somchai" });
    await seedUser(db, "org-a", "p2");
    await seedUser(db, "org-a", "p3", { customName: "  \t" });
    await seedUser(db, "org-a", "p4", { status: "BLOCKED" });
    await seedProtocol(db, "org-a", "knee");
    await seedProtocol(db, "org-a", "back", { archivedAt: 5 });
    await seedProtocol(db, "org-a", "unused");
    await seedApplication(db, "app-1", "p1", "knee");
    await seedApplication(db, "app-2", "p2", "knee");
    await seedApplication(db, "app-3", "p1", "back");
    await seedApplication(db, "app-4", "p3", "unused", { status: "CANCELLED" });

    const body = await dashboard();

    expect(body.activePatients).toBe(3);
    expect(body.activePatientsWithoutName).toBe(2);
    expect(body.activeApplications).toBe(3);
    expect(body.protocolsInUse).toBe(2);
  });

  test("today counts and lists leave out SKIPPED, count QUEUED as pending and are not capped", async () => {
    const db = local.env.DB;
    await seedApp();
    await seedJob(db, "sent-1", "app-a", BKK_START + HOUR, { status: "SENT", sentAt: BKK_START + HOUR + 5000 });
    await seedJob(db, "sent-2", "app-a", BKK_START + 2 * HOUR, { status: "SENT", sentAt: BKK_START + 2 * HOUR });
    await seedJob(db, "failed-1", "app-a", BKK_START + 3 * HOUR, { status: "FAILED", lastError: "LINE 400" });
    await seedJob(db, "skipped-1", "app-a", BKK_START + 5 * HOUR, { status: "SKIPPED" });
    await seedJob(db, "queued-1", "app-a", BKK_START + 11 * HOUR, { status: "QUEUED", lastError: "sending" });
    await seedJob(db, "pending-1", "app-a", BKK_START + 12 * HOUR);
    for (let n = 0; n < 12; n += 1) await seedJob(db, `more-${String(n).padStart(2, "0")}`, "app-a", BKK_START + 13 * HOUR + n, { status: "SENT" });

    const body = await dashboard();

    expect(body.today).toEqual({ sent: 14, pending: 2, failed: 1, total: 17 });
    expect(ids(body.upcoming)).toEqual(["queued-1", "pending-1"]);
    expect(body.sent).toHaveLength(14);
    expect(ids(body.sent).slice(0, 2)).toEqual(["more-11", "more-10"]);
    expect(ids(body.sent).slice(-2)).toEqual(["sent-2", "sent-1"]);
    expect(ids(body.failed)).toEqual(["failed-1"]);
  });

  test("rows carry the job snapshot, and only FAILED rows carry an error", async () => {
    const db = local.env.DB;
    await seedApp();
    await exec(db, "UPDATE protocol_details SET content = 'edited template'");
    await seedJob(db, "failed-1", "app-a", BKK_START + 3 * HOUR, {
      status: "FAILED",
      messageType: "VIDEO",
      content: "org-a/video.mp4",
      previewUrl: "org-a/preview.jpg",
      lastError: "LINE 400",
    });
    await seedJob(db, "queued-1", "app-a", BKK_START + 11 * HOUR, { status: "QUEUED", lastError: "sending", content: "flex json", messageType: "FLEX", altText: "Alt" });

    const body = await dashboard();

    expect(body.failed).toEqual([
      {
        jobId: "failed-1",
        scheduledAt: BKK_START + 3 * HOUR,
        sentAt: null,
        patientId: "patient-a",
        displayName: "Line patient-a",
        customName: "Name a",
        protocolId: "protocol-a",
        protocolName: "Protocol a",
        messageType: "VIDEO",
        content: "org-a/video.mp4",
        previewUrl: "org-a/preview.jpg",
        altText: null,
        status: "FAILED",
        lastError: "LINE 400",
      },
    ]);
    expect(body.upcoming).toEqual([
      {
        jobId: "queued-1",
        scheduledAt: BKK_START + 11 * HOUR,
        sentAt: null,
        patientId: "patient-a",
        displayName: "Line patient-a",
        customName: "Name a",
        protocolId: "protocol-a",
        protocolName: "Protocol a",
        messageType: "FLEX",
        content: "flex json",
        previewUrl: null,
        altText: "Alt",
        status: "QUEUED",
        lastError: null,
      },
    ]);
  });

  test("the clinic-local day ends at midnight, to the millisecond", async () => {
    const db = local.env.DB;
    await seedApp();
    await seedJob(db, "before", "app-a", BKK_START - 1);
    await seedJob(db, "first", "app-a", BKK_START);
    await seedJob(db, "last", "app-a", BKK_END - 1);
    await seedJob(db, "after", "app-a", BKK_END);

    expect(ids((await dashboard()).upcoming)).toEqual(["first", "last"]);
  });

  test("a Tokyo clinic gets its own day", async () => {
    const db = local.env.DB;
    await exec(db, "UPDATE organizations SET timezone = 'Asia/Tokyo' WHERE id = 'org-a'");
    await seedApp();
    await seedJob(db, "before", "app-a", TOKYO_START - 1);
    await seedJob(db, "first", "app-a", TOKYO_START);
    await seedJob(db, "last", "app-a", TOKYO_END - 1);
    await seedJob(db, "after", "app-a", TOKYO_END);

    expect(ids((await dashboard()).upcoming)).toEqual(["first", "last"]);
  });

  test("the 7 day rate covers today and the 6 days before it, by scheduled time", async () => {
    const db = local.env.DB;
    await seedApp();
    const windowStart = BKK_START - 6 * DAY;
    await seedJob(db, "just-before", "app-a", windowStart - 1, { status: "FAILED" });
    await seedJob(db, "first-instant", "app-a", windowStart, { status: "SENT" });
    await seedJob(db, "failed-old", "app-a", BKK_START - 3 * DAY, { status: "FAILED" });
    await seedJob(db, "sent-old", "app-a", BKK_START - 2 * DAY, { status: "SENT" });
    await seedJob(db, "skipped-old", "app-a", BKK_START - 2 * DAY, { status: "SKIPPED" });
    await seedJob(db, "pending-old", "app-a", BKK_START - DAY, { status: "PENDING" });
    await seedJob(db, "sent-today", "app-a", BKK_START + HOUR, { status: "SENT" });
    await seedJob(db, "sent-tomorrow", "app-a", BKK_END, { status: "SENT" });

    expect((await dashboard()).successRate7d).toEqual({ rate: 0.75, sent: 3, failed: 1 });
  });

  test("the rate is null when nothing was sent or failed, with both counts present", async () => {
    await seedApp();
    await seedJob(local.env.DB, "skipped", "app-a", BKK_START - DAY, { status: "SKIPPED" });
    await seedJob(local.env.DB, "pending", "app-a", BKK_START + HOUR);

    expect((await dashboard()).successRate7d).toEqual({ rate: null, sent: 0, failed: 0 });
  });

  test("recent completions are the 5 latest by expiry, ties by id, newest first", async () => {
    const db = local.env.DB;
    await seedUser(db, "org-a", "p1", { customName: "Somchai" });
    await seedProtocol(db, "org-a", "knee", { name: "Knee" });
    for (let n = 1; n <= 7; n += 1) await seedApplication(db, `done-${n}`, "p1", "knee", { status: "COMPLETED", appliedAt: 500, expiresAt: 10_000 + n * 1000 });
    await seedApplication(db, "done-8", "p1", "knee", { status: "COMPLETED", appliedAt: 500, expiresAt: 17_000 });
    await seedApplication(db, "still-active", "p1", "knee", { expiresAt: 90_000 });

    const body = await dashboard();

    expect(body.recentCompleted.map((row) => row["applicationId"])).toEqual(["done-8", "done-7", "done-6", "done-5", "done-4"]);
    expect(body.recentCompleted[0]).toEqual({
      applicationId: "done-8",
      patientId: "p1",
      displayName: "Line p1",
      customName: "Somchai",
      protocolId: "knee",
      protocolName: "Knee",
      appliedAt: 500,
      expiresAt: 17_000,
    });
  });

  test("lineTokenRejected is returned as stored, and reading it changes nothing", async () => {
    const db = local.env.DB;
    const snapshot = () => rows(db, "SELECT * FROM organizations ORDER BY id");

    await exec(db, "UPDATE organizations SET line_token_rejected = 1 WHERE id = 'org-a'");
    const before = await snapshot();
    expect((await dashboard()).lineTokenRejected).toBe(true);
    expect(await snapshot()).toEqual(before);

    await exec(db, "UPDATE organizations SET line_token_rejected = 0 WHERE id = 'org-a'");
    expect((await dashboard()).lineTokenRejected).toBe(false);
  });

  test("ADMIN and STAFF can read, and no session is a 401", async () => {
    expect((await call("GET", "/dashboard", adminA)).status).toBe(200);
    expect((await call("GET", "/dashboard", staffA)).status).toBe(200);
    expect((await call("GET", "/dashboard")).status).toBe(401);
  });

  test("nothing of another clinic shows, even through a protocol of another clinic", async () => {
    const db = local.env.DB;
    await seedApp("org-b", "b");
    await seedJob(db, "b-sent", "app-b", BKK_START + HOUR, { status: "SENT" });
    await seedJob(db, "b-failed", "app-b", BKK_START + 2 * HOUR, { status: "FAILED" });
    await seedJob(db, "b-pending", "app-b", BKK_START + 3 * HOUR);
    await seedApplication(db, "b-done", "patient-b", "protocol-b", { status: "COMPLETED" });
    await seedUser(db, "org-a", "patient-a");
    await seedApplication(db, "mixed", "patient-a", "protocol-b");
    await seedJob(db, "mixed-job", "mixed", BKK_START + 4 * HOUR);

    const body = await dashboard();

    expect(body).toEqual({
      activePatients: 1,
      activePatientsWithoutName: 1,
      protocolsInUse: 0,
      activeApplications: 0,
      today: { sent: 0, pending: 0, failed: 0, total: 0 },
      successRate7d: { rate: null, sent: 0, failed: 0 },
      upcoming: [],
      sent: [],
      failed: [],
      recentCompleted: [],
      lineTokenRejected: false,
    });
    expect((await dashboard(staffB)).today).toEqual({ sent: 1, pending: 1, failed: 1, total: 3 });
  });

  test("a database failure is a 503 and writes nothing", async () => {
    await seedApp();
    await seedJob(local.env.DB, "pending", "app-a", BKK_START + HOUR);
    const before = await rows(local.env.DB, "SELECT * FROM scheduled_jobs");
    const down = new Proxy(local.env.DB, {
      get(inner, property) {
        const value: unknown = Reflect.get(inner, property);
        if (typeof value !== "function") return value;
        if (property === "batch") return () => Promise.reject(new Error("down"));
        return value.bind(inner);
      },
    });
    useEnv({ ...local.env, DB: down });

    const response = await call("GET", "/dashboard", staffA);

    expect(response.status).toBe(503);
    expect(((await response.json()) as { _tag: string })._tag).toBe("DatabaseUnavailable");
    expect(await rows(local.env.DB, "SELECT * FROM scheduled_jobs")).toEqual(before);
  });
});

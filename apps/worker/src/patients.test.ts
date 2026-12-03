import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { openLocalWorkerEnv, type LocalWorkerEnv } from "./local-d1.ts";
import { Crypto, CryptoLive } from "./services.ts";
import { makeHandler } from "./worker.ts";

let local: LocalWorkerEnv;
let handler: (request: Request) => Promise<Response>;

// Local D1 setup takes about 2s and has exceeded the 5s default under load.
beforeAll(async () => {
  local = await openLocalWorkerEnv();
  handler = makeHandler(local.env);
}, 30_000);

afterAll(async () => {
  await local.dispose();
});

function call(method: string, path: string, cookie?: string, body?: unknown): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json" });
  if (cookie !== undefined) headers.set("cookie", cookie);
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  return handler(new Request(`https://api.test${path}`, init));
}

async function exec(sql: string, ...params: (string | number | null)[]): Promise<void> {
  await local.env.DB.prepare(sql).bind(...params).run();
}

const sha256Hex = (value: string) => Effect.runPromise(Effect.flatMap(Crypto, (crypto) => crypto.sha256Hex(value)).pipe(Effect.provide(CryptoLive)));

async function seedOrg(id: string): Promise<void> {
  await exec(
    "INSERT INTO organizations (id, name, line_channel_id, line_channel_secret, line_channel_token, key_version, created_at) VALUES (?, ?, ?, 'x', 'x', 1, 1000)",
    id,
    `Clinic ${id}`,
    `chan-${id}`,
  );
}

async function seedStaff(orgId: string, id: string, role: "ADMIN" | "STAFF"): Promise<string> {
  await exec(
    "INSERT INTO staff_users (id, organization_id, email, password_hash, name, role, status, created_at) VALUES (?, ?, ?, 'unused', ?, ?, 'ACTIVE', 1000)",
    id,
    orgId,
    `${id}@clinic.test`,
    id,
    role,
  );
  await exec("INSERT INTO sessions (id, staff_user_id, session_id_hash, expires_at) VALUES (?, ?, ?, 99999999999999)", `s-${id}`, id, await sha256Hex(`token-${id}`));
  return `__Host-sid=token-${id}`;
}

type Seed = { id: string; org?: string; display?: string; custom?: string | null; status?: "ACTIVE" | "BLOCKED"; createdAt?: number };

async function seedPatient({ id, org = "org-a", display = id, custom = null, status = "ACTIVE", createdAt = 1000 }: Seed): Promise<void> {
  await exec(
    "INSERT INTO users (id, organization_id, line_user_id, display_name, picture_url, custom_name, status, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?)",
    id,
    org,
    `U-${id}`,
    display,
    custom,
    status,
    createdAt,
  );
}

type Listing = {
  patients: { id: string; displayName: string; pictureUrl: string | null; customName: string | null; status: string; createdAt: number }[];
  total: number;
  page: number;
  pageSize: number;
  counts: { all: number; active: number; blocked: number; noRealName: number };
};

async function list(cookie: string, query = ""): Promise<Listing> {
  const response = await call("GET", `/patients${query}`, cookie);
  expect(response.status).toBe(200);
  return (await response.json()) as Listing;
}

const ids = (listing: Listing) => listing.patients.map((patient) => patient.id);

let staffA: string;
let staffB: string;
let adminA: string;

beforeEach(async () => {
  for (const table of ["sessions", "staff_users", "users", "organizations"]) await exec(`DELETE FROM ${table}`);
  await seedOrg("org-a");
  await seedOrg("org-b");
  staffA = await seedStaff("org-a", "staff-a", "STAFF");
  adminA = await seedStaff("org-a", "admin-a", "ADMIN");
  staffB = await seedStaff("org-b", "staff-b", "STAFF");
});

describe("GET /patients", () => {
  test("refuses a request without a session", async () => {
    expect((await call("GET", "/patients")).status).toBe(401);
  });

  test("an empty clinic returns an empty list and zero counts", async () => {
    expect(await list(staffA)).toEqual({ patients: [], total: 0, page: 1, pageSize: 20, counts: { all: 0, active: 0, blocked: 0, noRealName: 0 } });
  });

  test("lists newest first, ties by id descending, for both STAFF and ADMIN", async () => {
    await seedPatient({ id: "p1", createdAt: 1 });
    await seedPatient({ id: "p2", createdAt: 3 });
    await seedPatient({ id: "p3", createdAt: 3 });

    expect((await list(staffA)).patients.map((patient) => patient.createdAt)).toEqual([3, 3, 1]);
    expect(ids(await list(staffA))).toEqual(["p3", "p2", "p1"]);
    expect(ids(await list(adminA))).toEqual(["p3", "p2", "p1"]);
  });

  test("search matches the real name or the LINE name, ignoring case, and does not treat % as a wildcard", async () => {
    await seedPatient({ id: "p1", display: "Somchai Jai", custom: null });
    await seedPatient({ id: "p2", display: "line-name", custom: "Khun SOMYING" });
    await seedPatient({ id: "p3", display: "100% sure", custom: "Other" });

    expect(ids(await list(staffA, "?search=somch")).sort()).toEqual(["p1"]);
    expect(ids(await list(staffA, "?search=somying"))).toEqual(["p2"]);
    expect(ids(await list(staffA, "?search=%25"))).toEqual(["p3"]);
    expect((await list(staffA, "?search=%20%20")).total).toBe(3);
  });

  test("search finds Thai text", async () => {
    await seedPatient({ id: "p1", display: "สมชาย ใจดี" });
    await seedPatient({ id: "p2", display: "x", custom: "คุณสมหญิง" });

    expect(ids(await list(staffA, `?search=${encodeURIComponent("สม")}`)).sort()).toEqual(["p1", "p2"]);
    expect(ids(await list(staffA, `?search=${encodeURIComponent("หญิง")}`))).toEqual(["p2"]);
  });

  test("each filter selects its group, and counts respect the search but not the filter", async () => {
    await seedPatient({ id: "p1", display: "ann", custom: "Ann", status: "ACTIVE", createdAt: 1 });
    await seedPatient({ id: "p2", display: "ann2", custom: null, status: "ACTIVE", createdAt: 2 });
    await seedPatient({ id: "p3", display: "ann3", custom: " \t ", status: "BLOCKED", createdAt: 3 });
    await seedPatient({ id: "p4", display: "bob", custom: null, status: "BLOCKED", createdAt: 4 });

    const active = await list(staffA, "?filter=active&search=ann");
    expect(ids(active)).toEqual(["p2", "p1"]);
    expect(active.total).toBe(2);
    expect(active.counts).toEqual({ all: 3, active: 2, blocked: 1, noRealName: 2 });
    expect(ids(await list(staffA, "?filter=blocked"))).toEqual(["p4", "p3"]);
    expect(ids(await list(staffA, "?filter=noRealName"))).toEqual(["p4", "p3", "p2"]);
    expect((await list(staffA, "?filter=noRealName")).total).toBe(3);
    expect((await list(staffA)).counts).toEqual({ all: 4, active: 2, blocked: 2, noRealName: 3 });
  });

  test("pages with a total that does not depend on the page", async () => {
    for (let n = 1; n <= 5; n += 1) await seedPatient({ id: `p${n}`, createdAt: n });

    const second = await list(staffA, "?page=2&pageSize=2");
    expect(ids(second)).toEqual(["p3", "p2"]);
    expect([second.total, second.page, second.pageSize]).toEqual([5, 2, 2]);
    const beyond = await list(staffA, "?page=9&pageSize=2");
    expect([ids(beyond), beyond.total]).toEqual([[], 5]);
  });

  test("refuses a bad filter, page or page size with 400", async () => {
    for (const query of ["?filter=all2", "?page=0", "?page=x", "?pageSize=0", "?pageSize=101", "?page=1.5", `?search=${"a".repeat(101)}`]) {
      expect((await call("GET", `/patients${query}`, staffA)).status).toBe(400);
    }
  });

  test("never shows another clinic's patients or counts", async () => {
    await seedPatient({ id: "mine", org: "org-a" });
    await seedPatient({ id: "theirs", org: "org-b", status: "BLOCKED" });

    const listing = await list(staffA);
    expect(ids(listing)).toEqual(["mine"]);
    expect(listing.counts).toEqual({ all: 1, active: 1, blocked: 0, noRealName: 1 });
    expect(ids(await list(staffB))).toEqual(["theirs"]);
  });
});

describe("PATCH /patients/:id", () => {
  test("sets a trimmed real name and returns the patient", async () => {
    await seedPatient({ id: "p1", display: "Somchai" });

    const response = await call("PATCH", "/patients/p1", staffA, { customName: "  Khun Somchai  " });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: "p1", displayName: "Somchai", pictureUrl: null, customName: "Khun Somchai", status: "ACTIVE", createdAt: 1000 });
  });

  test("clears the real name with null or blank text", async () => {
    await seedPatient({ id: "p1", custom: "Khun" });
    for (const customName of [null, "   "]) {
      await exec("UPDATE users SET custom_name = 'Khun'");
      const response = await call("PATCH", "/patients/p1", staffA, { customName });
      expect(await response.json()).toMatchObject({ customName: null });
    }
    expect((await list(staffA)).counts.noRealName).toBe(1);
  });

  test("refuses a name over 100 characters with 400", async () => {
    await seedPatient({ id: "p1" });

    expect((await call("PATCH", "/patients/p1", staffA, { customName: "a".repeat(101) })).status).toBe(400);
  });

  test("answers 404 and changes nothing for an unknown patient or another clinic's patient", async () => {
    await seedPatient({ id: "theirs", org: "org-b", custom: "Original" });

    expect((await call("PATCH", "/patients/theirs", staffA, { customName: "Hacked" })).status).toBe(404);
    expect((await call("PATCH", "/patients/nope", staffA, { customName: "x" })).status).toBe(404);
    expect((await list(staffB)).patients[0]?.customName).toBe("Original");
  });
});

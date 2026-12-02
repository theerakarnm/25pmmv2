import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { openLocalWorkerEnv, type LocalWorkerEnv } from "./local-d1.ts";
import { Crypto, CryptoLive } from "./services.ts";
import { makeHandler } from "./worker.ts";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const PASSWORD = "correct horse battery";

let local: LocalWorkerEnv;
let handler: (request: Request) => Promise<Response>;

beforeAll(async () => {
  local = await openLocalWorkerEnv();
  handler = makeHandler(local.env);
});

afterAll(async () => {
  await local.dispose();
});

type Options = { body?: unknown; cookie?: string; handler?: (request: Request) => Promise<Response> };

function call(method: string, path: string, options: Options = {}): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json" });
  if (options.cookie !== undefined) headers.set("cookie", options.cookie);
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) init.body = JSON.stringify(options.body);
  return (options.handler ?? handler)(new Request(`https://api.test${path}`, init));
}

async function exec(sql: string, ...params: (string | number | null)[]): Promise<void> {
  await local.env.DB.prepare(sql).bind(...params).run();
}

async function all<T>(sql: string, ...params: (string | number | null)[]): Promise<T[]> {
  const result = await local.env.DB.prepare(sql).bind(...params).all<T>();
  return result.results;
}

async function sha256Hex(value: string): Promise<string> {
  return Effect.runPromise(Effect.flatMap(Crypto, (crypto) => crypto.sha256Hex(value)).pipe(Effect.provide(CryptoLive)));
}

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
  const token = `token-${id}`;
  await exec("INSERT INTO sessions (id, staff_user_id, session_id_hash, expires_at) VALUES (?, ?, ?, 99999999999999)", `s-${id}`, id, await sha256Hex(token));
  return `__Host-sid=${token}`;
}

type StaffRow = {
  id: string;
  organization_id: string;
  email: string;
  password_hash: string | null;
  name: string;
  role: string;
  status: string;
  invite_token_hash: string | null;
  invite_expiry: number | null;
};

async function staffRow(id: string): Promise<StaffRow | undefined> {
  return (await all<StaffRow>("SELECT * FROM staff_users WHERE id = ?", id))[0];
}

type Invited = { id: string; setPasswordPath: string; token: string };

async function invite(cookie: string, email: string, role: "ADMIN" | "STAFF" = "STAFF"): Promise<Invited> {
  const response = await call("POST", "/staff", { cookie, body: { email, name: "New Person", role } });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { id: string; setPasswordPath: string };
  return { ...body, token: new URL(body.setPasswordPath, "https://api.test").searchParams.get("token") ?? "" };
}

let adminA: string;
let staffA: string;
let adminB: string;

beforeEach(async () => {
  for (const table of ["audit_logs", "sessions", "staff_users", "organizations"]) await exec(`DELETE FROM ${table}`);
  await seedOrg("org-a");
  await seedOrg("org-b");
  adminA = await seedStaff("org-a", "admin-a", "ADMIN");
  staffA = await seedStaff("org-a", "staff-a", "STAFF");
  adminB = await seedStaff("org-b", "admin-b", "ADMIN");
});

describe("POST /staff", () => {
  test("invites a person: 201 with the set-password path, an INVITED row with no password, a 7 day expiry and only the token hash stored", async () => {
    const before = Date.now();
    const response = await call("POST", "/staff", { cookie: adminA, body: { email: "Nok@Clinic.test", name: "  Nok  ", role: "STAFF" } });

    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as { id: string; setPasswordPath: string };
    expect(Object.keys(body).sort()).toEqual(["id", "setPasswordPath"]);
    expect(body.setPasswordPath).toMatch(/^\/staff\/set-password\?token=[A-Za-z0-9_-]{43}$/);
    const token = body.setPasswordPath.split("token=")[1] ?? "";
    const row = await staffRow(body.id);
    expect(row).toMatchObject({ organization_id: "org-a", email: "Nok@Clinic.test", name: "Nok", role: "STAFF", status: "INVITED", password_hash: null });
    expect(row?.invite_token_hash).toBe(await sha256Hex(token));
    expect(row?.invite_token_hash).not.toBe(token);
    expect(row?.invite_expiry).toBeGreaterThanOrEqual(before + WEEK_MS);
    expect(row?.invite_expiry).toBeLessThanOrEqual(Date.now() + WEEK_MS);
  });

  test("an invited person cannot sign in with any password", async () => {
    await invite(adminA, "nok@clinic.test");

    for (const password of [PASSWORD, "", "unused"]) {
      expect((await call("POST", "/sign-in", { body: { email: "nok@clinic.test", password } })).status).toBe(401);
    }
  });

  test("a duplicate email, even in another clinic, is 409 and leaves the first row unchanged", async () => {
    const first = await invite(adminA, "nok@clinic.test");
    const before = await staffRow(first.id);

    for (const cookie of [adminA, adminB]) {
      const response = await call("POST", "/staff", { cookie, body: { email: "nok@clinic.test", name: "Other", role: "ADMIN" } });
      expect(response.status).toBe(409);
    }
    expect(await staffRow(first.id)).toEqual(before);
    expect(await all("SELECT id FROM staff_users WHERE email = ?", "nok@clinic.test")).toHaveLength(1);
  });

  test("refuses a malformed body with 400 and echoes nothing the client sent", async () => {
    const secretish = "leaky value with spaces";
    for (const body of [
      { email: secretish, name: "Nok", role: "STAFF" },
      { email: "a@b.test", name: "   ", role: "STAFF" },
      { email: "a@b.test", name: "x".repeat(101), role: "STAFF" },
      { email: "a@b.test", name: "Nok", role: secretish },
      { email: `${"a".repeat(250)}@b.test`, name: "Nok", role: "STAFF" },
    ]) {
      const response = await call("POST", "/staff", { cookie: adminA, body });
      expect(response.status).toBe(400);
      const text = await response.text();
      expect(text).not.toContain(secretish);
      expect(text).not.toContain("aaaaaaaaaa");
    }
    expect(await all("SELECT id FROM staff_users WHERE organization_id = ?", "org-a")).toHaveLength(2);
  });
});

describe("GET /staff", () => {
  test("lists exactly id, email, name, role, status, last sign-in and creation time of the caller's clinic only", async () => {
    const invited = await invite(adminA, "nok@clinic.test");
    await exec("UPDATE staff_users SET last_sign_in = 5000 WHERE id = 'staff-a'");

    const response = await call("GET", "/staff", { cookie: adminA });

    expect(response.status).toBe(200);
    const rows = ((await response.json()) as { id: string }[]).sort((left, right) => left.id.localeCompare(right.id));
    expect(rows).toEqual(
      [
        { id: "admin-a", email: "admin-a@clinic.test", name: "admin-a", role: "ADMIN", status: "ACTIVE", lastSignIn: null, createdAt: 1000 },
        { id: "staff-a", email: "staff-a@clinic.test", name: "staff-a", role: "STAFF", status: "ACTIVE", lastSignIn: 5000, createdAt: 1000 },
        { id: invited.id, email: "nok@clinic.test", name: "New Person", role: "STAFF", status: "INVITED", lastSignIn: null, createdAt: expect.any(Number) },
      ].sort((left, right) => left.id.localeCompare(right.id)),
    );
  });
});

describe("admin only", () => {
  test("a STAFF session gets 403 and no session gets 401 on every route except set-password", async () => {
    const target = await invite(adminA, "nok@clinic.test");
    const routes: [string, string, unknown][] = [
      ["POST", "/staff", { email: "x@y.test", name: "X", role: "STAFF" }],
      ["GET", "/staff", undefined],
      ["POST", `/staff/${target.id}/resend`, undefined],
      ["PATCH", `/staff/${target.id}`, { role: "ADMIN" }],
      ["DELETE", `/staff/${target.id}`, undefined],
    ];
    const before = await all("SELECT * FROM staff_users ORDER BY id");

    for (const [method, path, body] of routes) {
      expect((await call(method, path, { cookie: staffA, body })).status).toBe(403);
      expect((await call(method, path, { body })).status).toBe(401);
    }
    expect(await all("SELECT * FROM staff_users ORDER BY id")).toEqual(before);
    expect(await all("SELECT id FROM audit_logs")).toEqual([]);
  });
});

describe("POST /staff/set-password", () => {
  test("activates the person, clears the token, creates no session or cookie, and then sign-in with that password works", async () => {
    const invited = await invite(adminA, "nok@clinic.test");
    const sessionsBefore = await all("SELECT id FROM sessions");

    const response = await call("POST", "/staff/set-password", { body: { token: invited.token, password: PASSWORD } });

    expect(response.status).toBe(204);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(await all("SELECT id FROM sessions")).toEqual(sessionsBefore);
    const row = await staffRow(invited.id);
    expect(row).toMatchObject({ status: "ACTIVE", invite_token_hash: null, invite_expiry: null });
    expect(row?.password_hash).toMatch(/^pbkdf2-sha256\$100000\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
    expect((await call("POST", "/sign-in", { body: { email: "nok@clinic.test", password: "wrong password" } })).status).toBe(401);
    const signIn = await call("POST", "/sign-in", { body: { email: "nok@clinic.test", password: PASSWORD } });
    expect(signIn.status).toBe(204);
    expect(signIn.headers.get("set-cookie")).toContain("__Host-sid=");
  });

  test("an unknown, expired or already used token is 400 with one identical body, and writes nothing", async () => {
    const expired = await invite(adminA, "expired@clinic.test");
    await exec("UPDATE staff_users SET invite_expiry = 1 WHERE id = ?", expired.id);
    const used = await invite(adminA, "used@clinic.test");
    expect((await call("POST", "/staff/set-password", { body: { token: used.token, password: PASSWORD } })).status).toBe(204);
    const usedRow = await staffRow(used.id);
    const unknownToken = "A".repeat(43);
    const staffBefore = await all("SELECT * FROM staff_users ORDER BY id");

    const bodies: string[] = [];
    for (const token of [unknownToken, expired.token, used.token]) {
      const response = await call("POST", "/staff/set-password", { body: { token, password: "another password" } });
      expect(response.status).toBe(400);
      bodies.push(await response.text());
    }

    expect(new Set(bodies).size).toBe(1);
    expect(await all("SELECT * FROM staff_users ORDER BY id")).toEqual(staffBefore);
    expect(await staffRow(used.id)).toEqual(usedRow);
  });

  test("a malformed token or password is 400, echoes nothing and writes nothing", async () => {
    const invited = await invite(adminA, "nok@clinic.test");
    const before = await staffRow(invited.id);
    const bad = "bad token with spaces and more than enough length to look real";
    const shortPassword = "short-pw";
    for (const body of [
      { token: bad, password: PASSWORD },
      { token: invited.token.slice(1), password: PASSWORD },
      { token: `${invited.token}A`, password: PASSWORD },
      { token: `${invited.token.slice(1)}+`, password: PASSWORD },
      { token: invited.token, password: shortPassword.slice(1) },
      { token: invited.token, password: "p".repeat(129) },
    ]) {
      const response = await call("POST", "/staff/set-password", { body });
      expect(response.status).toBe(400);
      const text = await response.text();
      for (const value of [bad, invited.token, shortPassword.slice(1), "pppppppppp", PASSWORD]) expect(text).not.toContain(value);
    }
    expect(await staffRow(invited.id)).toEqual(before);
  });

  test("two racing requests with one token activate once and the loser gets 400", async () => {
    const invited = await invite(adminA, "nok@clinic.test");

    const statuses = (
      await Promise.all(["first password", "second password"].map((password) => call("POST", "/staff/set-password", { body: { token: invited.token, password } })))
    ).map((response) => response.status);

    expect(statuses.sort()).toEqual([204, 400]);
  });
});

describe("POST /staff/:id/resend", () => {
  test("rotates the token and expiry while INVITED: the old token stops working and the new one works", async () => {
    const invited = await invite(adminA, "nok@clinic.test");
    await exec("UPDATE staff_users SET invite_expiry = 1 WHERE id = ?", invited.id);
    const before = Date.now();

    const response = await call("POST", `/staff/${invited.id}/resend`, { cookie: adminA });

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as { setPasswordPath: string };
    expect(Object.keys(body)).toEqual(["setPasswordPath"]);
    expect(body.setPasswordPath).toMatch(/^\/staff\/set-password\?token=[A-Za-z0-9_-]{43}$/);
    const token = body.setPasswordPath.split("token=")[1] ?? "";
    expect(token).not.toBe(invited.token);
    const row = await staffRow(invited.id);
    expect(row?.invite_token_hash).toBe(await sha256Hex(token));
    expect(row?.invite_expiry).toBeGreaterThanOrEqual(before + WEEK_MS);
    expect((await call("POST", "/staff/set-password", { body: { token: invited.token, password: PASSWORD } })).status).toBe(400);
    expect((await call("POST", "/staff/set-password", { body: { token, password: PASSWORD } })).status).toBe(204);
  });

  test("an ACTIVE person is 409 and unchanged, and an absent id is 404", async () => {
    const before = await staffRow("staff-a");

    expect((await call("POST", "/staff/staff-a/resend", { cookie: adminA })).status).toBe(409);
    expect((await call("POST", "/staff/nobody/resend", { cookie: adminA })).status).toBe(404);

    expect(await staffRow("staff-a")).toEqual(before);
  });

  test("a person who finished set-up cannot be revived by resend", async () => {
    const invited = await invite(adminA, "nok@clinic.test");
    await call("POST", "/staff/set-password", { body: { token: invited.token, password: PASSWORD } });
    const before = await staffRow(invited.id);

    expect((await call("POST", `/staff/${invited.id}/resend`, { cookie: adminA })).status).toBe(409);

    expect(await staffRow(invited.id)).toEqual(before);
  });

  test("another clinic's invited person is 404 and nothing is written", async () => {
    const invitedInB = await invite(adminB, "nok@clinic.test");
    const before = await staffRow(invitedInB.id);

    expect((await call("POST", `/staff/${invitedInB.id}/resend`, { cookie: adminA })).status).toBe(404);

    expect(await staffRow(invitedInB.id)).toEqual(before);
  });
});

describe("PATCH /staff/:id", () => {
  test("an admin changes another person's role in both directions: 204", async () => {
    const promote = await call("PATCH", "/staff/staff-a", { cookie: adminA, body: { role: "ADMIN" } });
    expect(promote.status).toBe(204);
    expect((await staffRow("staff-a"))?.role).toBe("ADMIN");

    const demote = await call("PATCH", "/staff/staff-a", { cookie: adminA, body: { role: "STAFF" } });
    expect(demote.status).toBe(204);
    expect((await staffRow("staff-a"))?.role).toBe("STAFF");
  });

  test("changing your own role is 409 and writes nothing", async () => {
    const before = await staffRow("admin-a");

    expect((await call("PATCH", "/staff/admin-a", { cookie: adminA, body: { role: "STAFF" } })).status).toBe(409);
    expect((await call("PATCH", "/staff/admin-a", { cookie: adminA, body: { role: "ADMIN" } })).status).toBe(409);

    expect(await staffRow("admin-a")).toEqual(before);
  });

  test("another clinic's person and an absent id are 404 and nothing is written", async () => {
    const before = await staffRow("admin-b");

    expect((await call("PATCH", "/staff/admin-b", { cookie: adminA, body: { role: "STAFF" } })).status).toBe(404);
    expect((await call("PATCH", "/staff/nobody", { cookie: adminA, body: { role: "STAFF" } })).status).toBe(404);

    expect(await staffRow("admin-b")).toEqual(before);
  });

  test("a malformed role is 400 and echoes nothing", async () => {
    const response = await call("PATCH", "/staff/staff-a", { cookie: adminA, body: { role: "SUPER leaky" } });

    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain("SUPER leaky");
    expect((await staffRow("staff-a"))?.role).toBe("STAFF");
  });
});

describe("DELETE /staff/:id", () => {
  test("removes the person: audit row without credentials, their sessions gone, their cookie stops working, and no undo route exists", async () => {
    const hashed = await invite(adminA, "nok@clinic.test");
    await call("POST", "/staff/set-password", { body: { token: hashed.token, password: PASSWORD } });
    const stored = await staffRow(hashed.id);
    const signIn = await call("POST", "/sign-in", { body: { email: "nok@clinic.test", password: PASSWORD } });
    const nokCookie = (signIn.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    expect((await call("GET", "/me", { cookie: nokCookie })).status).toBe(200);
    expect((await call("GET", "/me", { cookie: staffA })).status).toBe(200);
    const before = Date.now();

    const response = await call("DELETE", `/staff/${hashed.id}`, { cookie: adminA });

    expect(response.status).toBe(204);
    expect(await staffRow(hashed.id)).toBeUndefined();
    expect(await all("SELECT id FROM sessions WHERE staff_user_id = ?", hashed.id)).toEqual([]);
    expect((await call("GET", "/me", { cookie: nokCookie })).status).toBe(401);
    expect((await call("GET", "/me", { cookie: staffA })).status).toBe(200);
    const audits = await all<{ organization_id: string; actor: string; action: string; entity: string; before_json: string; after_json: string | null; at: number }>(
      "SELECT * FROM audit_logs",
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ organization_id: "org-a", actor: "admin-a", action: "staff.remove", entity: hashed.id, after_json: null });
    expect(audits[0]?.at).toBeGreaterThanOrEqual(before);
    expect(audits[0]?.at).toBeLessThanOrEqual(Date.now());
    expect(JSON.parse(audits[0]?.before_json ?? "")).toEqual({
      id: hashed.id,
      organizationId: "org-a",
      email: "nok@clinic.test",
      name: "New Person",
      role: "STAFF",
      status: "ACTIVE",
      inviteExpiry: null,
      lastSignIn: expect.any(Number),
      createdAt: expect.any(Number),
    });
    expect(audits[0]?.before_json).not.toContain(stored?.password_hash ?? "missing");
    for (const path of ["restore", "undo"]) expect((await call("POST", `/staff/${hashed.id}/${path}`, { cookie: adminA })).status).toBe(404);
  });

  test("removing an invited person works, their token stops working, and the email can be invited again", async () => {
    const invited = await invite(adminA, "nok@clinic.test");

    expect((await call("DELETE", `/staff/${invited.id}`, { cookie: adminA })).status).toBe(204);

    expect((await call("POST", "/staff/set-password", { body: { token: invited.token, password: PASSWORD } })).status).toBe(400);
    expect((await call("POST", "/staff", { cookie: adminA, body: { email: "nok@clinic.test", name: "Again", role: "STAFF" } })).status).toBe(201);
  });

  test("removing yourself is 409 and writes nothing, even when another admin could take over", async () => {
    await seedStaff("org-a", "admin-2", "ADMIN");
    const staffBefore = await all("SELECT * FROM staff_users ORDER BY id");
    const sessionsBefore = await all("SELECT * FROM sessions ORDER BY id");

    expect((await call("DELETE", "/staff/admin-a", { cookie: adminA })).status).toBe(409);

    expect(await all("SELECT * FROM staff_users ORDER BY id")).toEqual(staffBefore);
    expect(await all("SELECT * FROM sessions ORDER BY id")).toEqual(sessionsBefore);
    expect(await all("SELECT id FROM audit_logs")).toEqual([]);
  });

  test("another clinic's person and an absent id are 404 and nothing is written", async () => {
    const staffBefore = await all("SELECT * FROM staff_users ORDER BY id");
    const sessionsBefore = await all("SELECT * FROM sessions ORDER BY id");

    expect((await call("DELETE", "/staff/admin-b", { cookie: adminA })).status).toBe(404);
    expect((await call("DELETE", "/staff/nobody", { cookie: adminA })).status).toBe(404);

    expect(await all("SELECT * FROM staff_users ORDER BY id")).toEqual(staffBefore);
    expect(await all("SELECT * FROM sessions ORDER BY id")).toEqual(sessionsBefore);
    expect(await all("SELECT id FROM audit_logs")).toEqual([]);
  });
});

// Through HTTP the guard is only reachable when the caller is demoted between authentication and the write,
// so this wraps the real local D1 and demotes the caller just before the guarded statement runs.
function demotingCallerBeforeWrite(db: D1Database, callerId: string): D1Database {
  let demoted = false;
  const demote = async () => {
    if (demoted) return;
    demoted = true;
    await db.prepare("UPDATE staff_users SET role = 'STAFF' WHERE id = ?").bind(callerId).run();
  };
  const executing = ["all", "run", "raw", "first"];
  const wrapStatement = (statement: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(statement, {
      get(target, property) {
        if (property === "bind") return (...values: unknown[]) => wrapStatement(target.bind(...values));
        const member = Reflect.get(target, property);
        if (typeof property === "string" && executing.includes(property)) return async (...args: unknown[]) => (await demote(), member.apply(target, args));
        return typeof member === "function" ? member.bind(target) : member;
      },
    });
  return new Proxy(db, {
    get(target, property) {
      const member = Reflect.get(target, property);
      if (property === "prepare") return (sql: string) => (/^update "staff_users" set "role"/i.test(sql) ? wrapStatement(target.prepare(sql)) : target.prepare(sql));
      if (property === "batch") return async (...args: unknown[]) => (await demote(), member.apply(target, args));
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
}

describe("last admin guard", () => {
  let racing: (request: Request) => Promise<Response>;

  beforeEach(async () => {
    await exec(
      "INSERT INTO staff_users (id, organization_id, email, password_hash, name, role, status, created_at) VALUES ('admin-2', 'org-a', 'admin-2@clinic.test', 'unused', 'admin-2', 'ADMIN', 'ACTIVE', 1000)",
    );
    await exec(
      "INSERT INTO staff_users (id, organization_id, email, password_hash, name, role, status, created_at) VALUES ('admin-invited', 'org-a', 'admin-invited@clinic.test', NULL, 'admin-invited', 'ADMIN', 'INVITED', 1000)",
    );
    await exec("INSERT INTO sessions (id, staff_user_id, session_id_hash, expires_at) VALUES ('s-admin-2', 'admin-2', 'hash-admin-2', 99999999999999)");
    racing = makeHandler({ ...local.env, DB: demotingCallerBeforeWrite(local.env.DB, "admin-a") });
  });

  test("demoting the last ACTIVE admin is 409 and writes nothing, even with an INVITED admin left", async () => {
    const response = await call("PATCH", "/staff/admin-2", { cookie: adminA, body: { role: "STAFF" }, handler: racing });

    expect(response.status).toBe(409);
    expect((await staffRow("admin-2"))?.role).toBe("ADMIN");
    expect((await staffRow("admin-a"))?.role).toBe("STAFF");
  });

  test("removing the last ACTIVE admin is 409 and writes no audit row, no deleted session and no deleted person", async () => {
    const response = await call("DELETE", "/staff/admin-2", { cookie: adminA, handler: racing });

    expect(response.status).toBe(409);
    expect(await staffRow("admin-2")).toBeDefined();
    expect(await all("SELECT id FROM sessions WHERE staff_user_id = ?", "admin-2")).toHaveLength(1);
    expect(await all("SELECT id FROM audit_logs")).toEqual([]);
  });

  test("promoting is still allowed when the caller was demoted, because it cannot lose an admin", async () => {
    const response = await call("PATCH", "/staff/staff-a", { cookie: adminA, body: { role: "ADMIN" }, handler: racing });

    expect(response.status).toBe(204);
    expect((await staffRow("staff-a"))?.role).toBe("ADMIN");
  });
});

describe("clinic isolation", () => {
  test("clinic A cannot list, resend, change or remove clinic B staff", async () => {
    const invitedInB = await invite(adminB, "b-invited@clinic.test");
    const before = await all("SELECT * FROM staff_users WHERE organization_id = 'org-b' ORDER BY id");

    const list = (await (await call("GET", "/staff", { cookie: adminA })).json()) as { id: string }[];
    expect(list.map((row) => row.id).sort()).toEqual(["admin-a", "staff-a"]);
    expect((await call("POST", `/staff/${invitedInB.id}/resend`, { cookie: adminA })).status).toBe(404);
    expect((await call("PATCH", `/staff/${invitedInB.id}`, { cookie: adminA, body: { role: "ADMIN" } })).status).toBe(404);
    expect((await call("DELETE", `/staff/${invitedInB.id}`, { cookie: adminA })).status).toBe(404);

    expect(await all("SELECT * FROM staff_users WHERE organization_id = 'org-b' ORDER BY id")).toEqual(before);
    expect(await all("SELECT id FROM audit_logs")).toEqual([]);
  });

  test("an invite lands in the caller's clinic whatever the body says", async () => {
    const response = await call("POST", "/staff", { cookie: adminA, body: { email: "x@y.test", name: "X", role: "STAFF", organizationId: "org-b" } });

    const body = (await response.json()) as { id: string };
    expect((await staffRow(body.id))?.organization_id).toBe("org-a");
  });
});

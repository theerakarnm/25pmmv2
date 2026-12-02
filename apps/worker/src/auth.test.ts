import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { openLocalWorkerEnv, type LocalWorkerEnv } from "./local-d1.ts";
import { Clock } from "./services.ts";
import worker, { makeHandler } from "./worker.ts";

// python3 -c "import hashlib,base64;b=lambda x:base64.urlsafe_b64encode(x).rstrip(b'=').decode();s=b'0123456789abcdef';print('pbkdf2-sha256\$100000\$%s\$%s'%(b(s),b(hashlib.pbkdf2_hmac('sha256',b'correct-horse-battery',s,100000,32))))"
const ADMIN_HASH = "pbkdf2-sha256$100000$MDEyMzQ1Njc4OWFiY2RlZg$EeRRL_0eJjNchuYJtnNV223g1evHP_1uWEIvslBdKnU";
// Same command with salt b'fedcba9876543210' and password b'staff-password-two'.
const STAFF_HASH = "pbkdf2-sha256$100000$ZmVkY2JhOTg3NjU0MzIxMA$oFxGBLlFdkSxE6za2Mk4XKhfncji6sQyOxkhn5GMF-c";

const ADMIN_PASSWORD = "correct-horse-battery";
const STAFF_PASSWORD = "staff-password-two";
const CLEARING_COOKIE = "__Host-sid=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax";
const COOKIE_PATTERN = /^__Host-sid=([A-Za-z0-9_-]{43}); Max-Age=604800; Path=\/; HttpOnly; Secure; SameSite=Lax$/;

let local: LocalWorkerEnv;

beforeAll(async () => {
  local = await openLocalWorkerEnv();
});

afterAll(async () => {
  await local.dispose();
});

async function exec(sql: string, ...params: (string | number | null)[]): Promise<void> {
  await local.env.DB.prepare(sql).bind(...params).run();
}

async function sessionRows(): Promise<{ session_id_hash: string; expires_at: number }[]> {
  const result = await local.env.DB.prepare("SELECT session_id_hash, expires_at FROM sessions").all<{
    session_id_hash: string;
    expires_at: number;
  }>();
  return result.results;
}

async function seedStaff(id: string, email: string, name: string, role: string, status: string, hash: string | null) {
  await exec(
    "INSERT INTO staff_users (id, organization_id, email, password_hash, name, role, status, created_at) VALUES (?, 'org1', ?, ?, ?, ?, ?, 1000)",
    id,
    email,
    hash,
    name,
    role,
    status,
  );
}

beforeEach(async () => {
  await exec("DELETE FROM sessions");
  await exec("DELETE FROM staff_users");
  await exec("DELETE FROM organizations");
  await exec(
    "INSERT INTO organizations (id, name, line_channel_id, line_channel_secret, line_channel_token, key_version, created_at, timezone) VALUES ('org1', 'Baan Suk Clinic', 'chan-1', 'FAKE-CIPHERTEXT-SECRET', 'FAKE-CIPHERTEXT-TOKEN', 1, 1000, 'Asia/Tokyo')",
  );
  await seedStaff("staff-admin", "admin@clinic.test", "Somchai Admin", "ADMIN", "ACTIVE", ADMIN_HASH);
  await seedStaff("staff-nurse", "nurse@clinic.test", "Malee Nurse", "STAFF", "ACTIVE", STAFF_HASH);
  await seedStaff("staff-invited", "invited@clinic.test", "Pim Invited", "STAFF", "INVITED", null);
});

function post(path: string, body: unknown, cookie?: string): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json" });
  if (cookie !== undefined) headers.set("cookie", cookie);
  return worker.fetch(new Request(`https://api.test${path}`, { method: "POST", headers, body: JSON.stringify(body) }), local.env);
}

function get(path: string, cookie?: string): Promise<Response> {
  const headers = new Headers();
  if (cookie !== undefined) headers.set("cookie", cookie);
  return worker.fetch(new Request(`https://api.test${path}`, { headers }), local.env);
}

async function signIn(email: string, password: string): Promise<string> {
  const response = await post("/sign-in", { email, password });
  expect(response.status).toBe(204);
  const match = COOKIE_PATTERN.exec(response.headers.get("set-cookie") ?? "");
  if (match === null || match[1] === undefined) throw new Error("no session cookie");
  return `__Host-sid=${match[1]}`;
}

describe("sign-in", () => {
  test("sets a hardened session cookie, returns no body, and stores only a hash of the session id", async () => {
    const before = Date.now();
    const response = await post("/sign-in", { email: "admin@clinic.test", password: ADMIN_PASSWORD });
    const after = Date.now();

    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    const setCookie = response.headers.get("set-cookie") ?? "";
    const match = COOKIE_PATTERN.exec(setCookie);
    expect(match).not.toBeNull();
    const token = match?.[1] ?? "";

    const rows = await sessionRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.session_id_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0]?.session_id_hash).not.toBe(token);
    const expiresAt = rows[0]?.expires_at ?? 0;
    expect(expiresAt).toBeGreaterThanOrEqual(before + 604_800_000);
    expect(expiresAt).toBeLessThanOrEqual(after + 604_800_000);
  });
});

describe("logout", () => {
  test("deletes the session row, clears the cookie, and the cookie stops working", async () => {
    const cookie = await signIn("admin@clinic.test", ADMIN_PASSWORD);
    expect((await get("/me", cookie)).status).toBe(200);

    const response = await post("/logout", {}, cookie);

    expect(response.status).toBe(204);
    expect(response.headers.get("set-cookie")).toBe(CLEARING_COOKIE);
    expect(await sessionRows()).toHaveLength(0);
    expect((await get("/me", cookie)).status).toBe(401);
  });

  test("answers 204 and clears the cookie even without a live session", async () => {
    const response = await post("/logout", {});

    expect(response.status).toBe(204);
    expect(response.headers.get("set-cookie")).toBe(CLEARING_COOKIE);
  });
});

describe("GET /me", () => {
  test("returns clinic name, staff name, role, staff id and clinic timezone for an admin", async () => {
    const cookie = await signIn("admin@clinic.test", ADMIN_PASSWORD);

    const response = await get("/me", cookie);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ clinicName: "Baan Suk Clinic", staffName: "Somchai Admin", role: "ADMIN", staffId: "staff-admin", timezone: "Asia/Tokyo" });
  });

  test("returns clinic name, staff name, role, staff id and clinic timezone for a staff member", async () => {
    const cookie = await signIn("nurse@clinic.test", STAFF_PASSWORD);

    const response = await get("/me", cookie);

    expect(await response.json()).toEqual({ clinicName: "Baan Suk Clinic", staffName: "Malee Nurse", role: "STAFF", staffId: "staff-nurse", timezone: "Asia/Tokyo" });
  });

  test("refuses a request with no cookie and reveals none of the profile fields", async () => {
    const response = await get("/me");
    const body = await response.text();

    expect(response.status).toBe(401);
    for (const leaked of ["Baan Suk Clinic", "Somchai Admin", "ADMIN", "role", "clinicName"]) {
      expect(body).not.toContain(leaked);
    }
  });

  test("refuses a session whose expiry has passed", async () => {
    const cookie = await signIn("admin@clinic.test", ADMIN_PASSWORD);
    await exec("UPDATE sessions SET expires_at = 1");

    const response = await get("/me", cookie);

    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain("Baan Suk Clinic");
  });

  test("refuses a live session once the staff member is no longer active", async () => {
    const cookie = await signIn("admin@clinic.test", ADMIN_PASSWORD);
    await exec("UPDATE staff_users SET status = 'INVITED' WHERE id = 'staff-admin'");

    expect((await get("/me", cookie)).status).toBe(401);
  });
});

describe("failed sign-in", () => {
  test("gives the same 401 body and writes no session for wrong password, unknown, invited and differently cased email", async () => {
    const attempts = [
      { email: "admin@clinic.test", password: "wrong-password" },
      { email: "nobody@clinic.test", password: ADMIN_PASSWORD },
      { email: "invited@clinic.test", password: ADMIN_PASSWORD },
      { email: "Admin@Clinic.test", password: ADMIN_PASSWORD },
    ];

    const bodies: string[] = [];
    for (const attempt of attempts) {
      const response = await post("/sign-in", attempt);
      expect(response.status).toBe(401);
      expect(response.headers.get("set-cookie")).toBeNull();
      bodies.push(await response.text());
    }

    expect(new Set(bodies).size).toBe(1);
    expect(await sessionRows()).toHaveLength(0);
  });
});

describe("malformed sign-in body", () => {
  const canary = "leak-canary-123";
  const bodies: [string, unknown][] = [
    ["password of the wrong type", { email: "admin@clinic.test", password: { value: canary } }],
    ["email of the wrong type", { email: [canary], password: canary }],
    ["missing email", { password: canary }],
    ["body that is a string", canary],
    ["body that is an array", [canary]],
  ];

  for (const [name, body] of bodies) {
    test(`rejects a ${name} without echoing what was sent`, async () => {
      const response = await post("/sign-in", body);

      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain(canary);
      expect(await sessionRows()).toHaveLength(0);
    });
  }

  test("rejects invalid JSON without echoing it", async () => {
    const response = await worker.fetch(
      new Request("https://api.test/sign-in", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: `{"password": "${canary}`,
      }),
      local.env,
    );

    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain(canary);
  });
});

describe("corrupt stored password hash", () => {
  test("answers 500 with no session and no detail when the hash is malformed or asks for too many iterations", async () => {
    const tooManyIterations = ADMIN_HASH.replace("$100000$", "$100001$");
    for (const stored of ["not-a-hash", tooManyIterations]) {
      await exec("UPDATE staff_users SET password_hash = ? WHERE id = 'staff-admin'", stored);

      const response = await post("/sign-in", { email: "admin@clinic.test", password: ADMIN_PASSWORD });

      expect(response.status).toBe(500);
      expect(await response.text()).not.toContain("staff-admin");
      expect(await sessionRows()).toHaveLength(0);
    }
  });
});

describe("last sign-in", () => {
  const NOW = 1_700_000_000_000;
  const signInAtNow = (body: unknown) =>
    makeHandler(local.env, undefined, undefined, Layer.succeed(Clock, { nowMs: Effect.succeed(NOW) }))(
      new Request("https://api.test/sign-in", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    );
  const lastSignIn = async (id: string) =>
    (await local.env.DB.prepare("SELECT last_sign_in FROM staff_users WHERE id = ?").bind(id).first<{ last_sign_in: number | null }>())?.last_sign_in;

  test("a successful sign-in stores the clock time for that person only", async () => {
    expect((await signInAtNow({ email: "admin@clinic.test", password: ADMIN_PASSWORD })).status).toBe(204);

    expect(await lastSignIn("staff-admin")).toBe(NOW);
    expect(await lastSignIn("staff-nurse")).toBeNull();
  });

  test("a wrong password, an unknown or invited email, and a corrupt hash leave it null", async () => {
    await exec("UPDATE staff_users SET password_hash = 'not-a-hash' WHERE id = 'staff-nurse'");
    const attempts = [
      { email: "admin@clinic.test", password: "wrong-password" },
      { email: "nobody@clinic.test", password: ADMIN_PASSWORD },
      { email: "invited@clinic.test", password: ADMIN_PASSWORD },
      { email: "nurse@clinic.test", password: STAFF_PASSWORD },
    ];

    for (const attempt of attempts) await signInAtNow(attempt);

    for (const id of ["staff-admin", "staff-nurse", "staff-invited"]) expect(await lastSignIn(id)).toBeNull();
  });
});

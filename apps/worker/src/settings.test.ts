import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Effect, Layer, Redacted } from "effect";
import { LineUnavailable } from "./errors.ts";
import { openLocalWorkerEnv, type LocalWorkerEnv } from "./local-d1.ts";
import { Crypto, CryptoLive, LineClient } from "./services.ts";
import { makeHandler } from "./worker.ts";

const ENCRYPTION_KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const BOOTSTRAP_TOKEN = "fake-bootstrap-token";
const SECRET_A = "fake-secret-a";
const TOKEN_A = "fake-token-a";
const SECRET_B = "fake-secret-b";
const TOKEN_B = "fake-token-b";

type LineOutcome = { kind: "accepted"; basicId: string; botUserId: string } | { kind: "rejected" } | { kind: "unavailable" };

let outcome: LineOutcome = { kind: "accepted", basicId: "@basic-a", botUserId: "U-bot-a" };
let checkedTokens: string[] = [];

const fakeLine = Layer.succeed(LineClient, {
  push: () => Effect.die(new Error("push is not used")),
  getProfile: () => Effect.die(new Error("getProfile is not used")),
  verifyToken: (token) => {
    checkedTokens.push(Redacted.value(token));
    if (outcome.kind === "unavailable") return Effect.fail(new LineUnavailable());
    return Effect.succeed(outcome.kind === "accepted" ? { _tag: "Accepted", basicId: outcome.basicId, botUserId: outcome.botUserId } : { _tag: "Rejected" });
  },
});

let local: LocalWorkerEnv;
let handler: (request: Request) => Promise<Response>;

beforeAll(async () => {
  local = await openLocalWorkerEnv();
  handler = makeHandler({ ...local.env, ENCRYPTION_KEY, SUPERADMIN_BOOTSTRAP_TOKEN: BOOTSTRAP_TOKEN }, fakeLine);
});

afterAll(async () => {
  await local.dispose();
});

type Options = { body?: unknown; cookie?: string; bearer?: string; authorization?: string; handler?: (request: Request) => Promise<Response> };

function call(method: string, path: string, options: Options = {}): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json" });
  if (options.cookie !== undefined) headers.set("cookie", options.cookie);
  if (options.bearer !== undefined) headers.set("authorization", `Bearer ${options.bearer}`);
  if (options.authorization !== undefined) headers.set("authorization", options.authorization);
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) init.body = JSON.stringify(options.body);
  return (options.handler ?? handler)(new Request(`https://api.test${path}`, init));
}

async function exec(sql: string, ...params: (string | number | null)[]): Promise<void> {
  await local.env.DB.prepare(sql).bind(...params).run();
}

type OrgRow = {
  id: string;
  name: string;
  line_channel_id: string;
  line_channel_secret: string;
  line_channel_token: string;
  key_version: number;
  timezone: string;
  line_basic_id: string | null;
  line_bot_user_id: string | null;
  line_token_rejected: number;
};

async function orgByChannel(channelId: string): Promise<OrgRow> {
  const row = await local.env.DB.prepare("SELECT * FROM organizations WHERE line_channel_id = ?").bind(channelId).first<OrgRow>();
  if (row === null) throw new Error(`no org for ${channelId}`);
  return row;
}

async function sha256Hex(value: string): Promise<string> {
  return Effect.runPromise(Effect.flatMap(Crypto, (crypto) => crypto.sha256Hex(value)).pipe(Effect.provide(CryptoLive)));
}

async function seedSession(orgId: string, staffId: string, role: "ADMIN" | "STAFF"): Promise<string> {
  await exec(
    "INSERT INTO staff_users (id, organization_id, email, password_hash, name, role, status, created_at) VALUES (?, ?, ?, 'unused', ?, ?, 'ACTIVE', 1000)",
    staffId,
    orgId,
    `${staffId}@clinic.test`,
    staffId,
    role,
  );
  const token = `token-${staffId}`;
  await exec("INSERT INTO sessions (id, staff_user_id, session_id_hash, expires_at) VALUES (?, ?, ?, 99999999999999)", `s-${staffId}`, staffId, await sha256Hex(token));
  return `__Host-sid=${token}`;
}

const clinicA = { name: "Baan Suk Clinic", lineChannelId: "chan-a", lineChannelSecret: SECRET_A, lineChannelToken: TOKEN_A, timezone: "Asia/Bangkok" };
const clinicB = { name: "Other Clinic", lineChannelId: "chan-b", lineChannelSecret: SECRET_B, lineChannelToken: TOKEN_B, timezone: "Asia/Tokyo" };

let adminA: string;
let staffA: string;
let adminB: string;
let orgA: OrgRow;
let orgB: OrgRow;

beforeEach(async () => {
  for (const table of ["sessions", "staff_users", "organizations"]) await exec(`DELETE FROM ${table}`);
  outcome = { kind: "accepted", basicId: "@basic-a", botUserId: "U-bot-a" };
  checkedTokens = [];
  expect((await call("POST", "/organizations", { bearer: BOOTSTRAP_TOKEN, body: clinicA })).status).toBe(201);
  expect((await call("POST", "/organizations", { bearer: BOOTSTRAP_TOKEN, body: clinicB })).status).toBe(201);
  orgA = await orgByChannel("chan-a");
  orgB = await orgByChannel("chan-b");
  adminA = await seedSession(orgA.id, "admin-a", "ADMIN");
  staffA = await seedSession(orgA.id, "staff-a", "STAFF");
  adminB = await seedSession(orgB.id, "admin-b", "ADMIN");
});

describe("POST /organizations", () => {
  test("stores the clinic with both credentials encrypted, key version 1, and creates no staff user or cookie", async () => {
    const response = await call("POST", "/organizations", {
      bearer: BOOTSTRAP_TOKEN,
      body: { ...clinicA, lineChannelId: "chan-new", name: "New Clinic", timezone: "Asia/Singapore" },
    });

    expect(response.status).toBe(201);
    expect(response.headers.get("set-cookie")).toBeNull();
    const row = await orgByChannel("chan-new");
    expect(await response.json()).toEqual({ id: row.id });
    expect(row).toMatchObject({ name: "New Clinic", key_version: 1, timezone: "Asia/Singapore", line_basic_id: null, line_token_rejected: 0 });
    expect(row.line_channel_secret).not.toContain(SECRET_A);
    expect(row.line_channel_token).not.toContain(TOKEN_A);
    expect(checkedTokens).toEqual([]);
    const staff = await local.env.DB.prepare("SELECT count(*) AS n FROM staff_users WHERE organization_id = ?").bind(row.id).first<{ n: number }>();
    expect(staff?.n).toBe(0);
  });

  test("encrypts so that the stored secret reveals only through the admin of that clinic", async () => {
    const response = await call("POST", "/settings/reveal-secret", { cookie: adminA });

    expect(await response.json()).toEqual({ channelSecret: SECRET_A });
  });

  test("refuses a missing, empty or wrong bearer token and a session cookie with 401", async () => {
    for (const options of [{}, { bearer: "" }, { bearer: "wrong-token" }, { cookie: adminA }]) {
      const response = await call("POST", "/organizations", { ...options, body: { ...clinicA, lineChannelId: "chan-x" } });
      expect(response.status).toBe(401);
    }
    expect(await local.env.DB.prepare("SELECT count(*) AS n FROM organizations").first()).toEqual({ n: 2 });
  });

  test("refuses a wrong scheme, another 7-char prefix and a bare token with 401 and stores nothing", async () => {
    for (const authorization of [`Basic: ${BOOTSTRAP_TOKEN}`, `Basic  ${BOOTSTRAP_TOKEN}`, `Bearer:${BOOTSTRAP_TOKEN}`, `bearer ${BOOTSTRAP_TOKEN}`, BOOTSTRAP_TOKEN]) {
      const response = await call("POST", "/organizations", { authorization, body: { ...clinicA, lineChannelId: "chan-scheme" } });
      expect(response.status).toBe(401);
    }
    expect(await local.env.DB.prepare("SELECT count(*) AS n FROM organizations WHERE line_channel_id = 'chan-scheme'").first()).toEqual({ n: 0 });
  });

  test("refuses with 401 before it looks at an invalid body", async () => {
    expect((await call("POST", "/organizations", { bearer: "wrong-token", body: { nope: 1 } })).status).toBe(401);
  });

  test("refuses every request when the bootstrap token is not configured", async () => {
    const unsetHandlers = [
      makeHandler({ ...local.env, ENCRYPTION_KEY }, fakeLine),
      makeHandler({ ...local.env, ENCRYPTION_KEY, SUPERADMIN_BOOTSTRAP_TOKEN: "" }, fakeLine),
    ];

    for (const unset of unsetHandlers) {
      for (const bearer of [undefined, "", BOOTSTRAP_TOKEN]) {
        const options: Options = { handler: unset, body: { ...clinicA, lineChannelId: "chan-x" } };
        if (bearer !== undefined) options.bearer = bearer;
        expect((await call("POST", "/organizations", options)).status).toBe(401);
      }
    }
  });

  test("answers 409 for a channel id that is already registered and leaves the first clinic as it was", async () => {
    const response = await call("POST", "/organizations", { bearer: BOOTSTRAP_TOKEN, body: { ...clinicB, name: "Impostor" } });

    expect(response.status).toBe(409);
    expect((await orgByChannel("chan-b")).name).toBe("Other Clinic");
  });

  test("rejects an unknown timezone, a blank name and a missing field with 400", async () => {
    for (const body of [{ ...clinicA, timezone: "Europe/London" }, { ...clinicA, name: "   " }, { name: "x" }]) {
      expect((await call("POST", "/organizations", { bearer: BOOTSTRAP_TOKEN, body })).status).toBe(400);
    }
  });

  test("a wrong-typed or over-long secret or token is refused with 400 and is echoed in neither the body nor the logs", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) => spyOn(console, method));
    try {
      const values = [["leak-canary"], { leak: "leak-canary" }, 123456789, "leak-canary-".repeat(60)];
      for (const field of ["lineChannelSecret", "lineChannelToken"]) {
        for (const value of values) {
          const orgs = await call("POST", "/organizations", { bearer: BOOTSTRAP_TOKEN, body: { ...clinicA, lineChannelId: "chan-x", [field]: value } });
          expect(orgs.status).toBe(400);
          const orgsText = await orgs.text();
          expect(orgsText).not.toContain("leak");
          expect(orgsText).not.toContain("123456789");
          const line = await call("PUT", "/settings/line", { cookie: adminA, body: { lineChannelId: "chan-x", lineChannelSecret: "s", lineChannelToken: "t", [field]: value } });
          expect(line.status).toBe(400);
          const lineText = await line.text();
          expect(lineText).not.toContain("leak");
          expect(lineText).not.toContain("123456789");
        }
      }
      expect(spies.flatMap((spy) => spy.mock.calls).join(" ")).not.toContain("leak-canary");
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe("ADMIN routes refuse before they read the body", () => {
  const routes: [string, string][] = [
    ["GET", "/settings"],
    ["POST", "/settings/reveal-secret"],
    ["PATCH", "/settings"],
    ["PUT", "/settings/line"],
  ];

  for (const [method, path] of routes) {
    test(`${method} ${path} answers 401 with no session and 403 for STAFF, even with an invalid body`, async () => {
      const body = { garbage: true };

      expect((await call(method, path, { body })).status).toBe(401);
      expect((await call(method, path, { body, cookie: staffA })).status).toBe(403);
      expect((await call(method, path, { body, cookie: "__Host-sid=unknown" })).status).toBe(401);
    });
  }
});

describe("GET /settings", () => {
  test("returns the clinic profile and the webhook URL on the request origin, with no credentials", async () => {
    const response = await call("GET", "/settings", { cookie: adminA });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      name: "Baan Suk Clinic",
      timezone: "Asia/Bangkok",
      lineChannelId: "chan-a",
      lineBasicId: null,
      lineTokenRejected: false,
      webhookUrl: "https://api.test/line/webhook",
    });
  });
});

describe("POST /settings/reveal-secret", () => {
  test("returns the decrypted channel secret with no-store and never the access token", async () => {
    const response = await call("POST", "/settings/reveal-secret", { cookie: adminA });
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(JSON.parse(text)).toEqual({ channelSecret: SECRET_A });
    expect(text).not.toContain(TOKEN_A);
  });

  test("fails with 500 and no detail when the stored ciphertext does not authenticate", async () => {
    await exec("UPDATE organizations SET key_version = 2 WHERE id = ?", orgA.id);

    const response = await call("POST", "/settings/reveal-secret", { cookie: adminA });

    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain(SECRET_A);
  });
});

describe("PATCH /settings", () => {
  test("renames with a trimmed name and changes only that", async () => {
    const response = await call("PATCH", "/settings", { cookie: adminA, body: { name: "  Renamed Clinic  " } });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ name: "Renamed Clinic", timezone: "Asia/Bangkok" });
    expect(await orgByChannel("chan-a")).toMatchObject({ name: "Renamed Clinic", timezone: "Asia/Bangkok" });
  });

  test("sets the timezone alone and both fields together", async () => {
    expect((await call("PATCH", "/settings", { cookie: adminA, body: { timezone: "Asia/Tokyo" } })).status).toBe(200);
    expect(await orgByChannel("chan-a")).toMatchObject({ name: "Baan Suk Clinic", timezone: "Asia/Tokyo" });

    await call("PATCH", "/settings", { cookie: adminA, body: { name: "Both", timezone: "Asia/Singapore" } });
    expect(await orgByChannel("chan-a")).toMatchObject({ name: "Both", timezone: "Asia/Singapore" });
  });

  test("rejects an empty body, a blank or over-long name and an unsupported timezone with 400", async () => {
    const bodies = [{}, { name: "   " }, { name: "x".repeat(101) }, { timezone: "Europe/London" }, { name: 5 }];
    for (const body of bodies) {
      expect((await call("PATCH", "/settings", { cookie: adminA, body })).status).toBe(400);
    }
    expect(await orgByChannel("chan-a")).toMatchObject({ name: "Baan Suk Clinic", timezone: "Asia/Bangkok" });
  });

  test("does not change channel credentials even when they are sent", async () => {
    const before = await orgByChannel("chan-a");

    await call("PATCH", "/settings", { cookie: adminA, body: { name: "Same", lineChannelId: "chan-hijack", lineChannelSecret: "x", lineChannelToken: "y" } });

    expect(await orgByChannel("chan-a")).toMatchObject({
      line_channel_secret: before.line_channel_secret,
      line_channel_token: before.line_channel_token,
    });
  });
});

describe("PUT /settings/line", () => {
  const replacement = { lineChannelId: "chan-a2", lineChannelSecret: "fake-secret-a2", lineChannelToken: "fake-token-a2" };

  test("stores the new channel id and fresh ciphertexts, records the LINE basic id and clears the rejected flag", async () => {
    await exec("UPDATE organizations SET line_token_rejected = 1 WHERE id = ?", orgA.id);
    const before = await orgByChannel("chan-a");

    const response = await call("PUT", "/settings/line", { cookie: adminA, body: replacement });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ lineChannelId: "chan-a2", lineBasicId: "@basic-a", lineTokenRejected: false });
    expect(checkedTokens).toEqual(["fake-token-a2"]);
    const row = await orgByChannel("chan-a2");
    expect(row).toMatchObject({ id: orgA.id, key_version: 1, line_basic_id: "@basic-a", line_token_rejected: 0 });
    expect(row.line_channel_secret).not.toBe(before.line_channel_secret);
    expect(row.line_channel_token).not.toBe(before.line_channel_token);
    const reveal = await call("POST", "/settings/reveal-secret", { cookie: adminA });
    expect(await reveal.json()).toEqual({ channelSecret: "fake-secret-a2" });
  });

  test("stores the bot user id from LINE, and clears it when the token is rejected", async () => {
    await call("PUT", "/settings/line", { cookie: adminA, body: replacement });
    expect(await orgByChannel("chan-a2")).toMatchObject({ line_bot_user_id: "U-bot-a" });

    outcome = { kind: "rejected" };
    await call("PUT", "/settings/line", { cookie: adminA, body: replacement });
    expect(await orgByChannel("chan-a2")).toMatchObject({ line_bot_user_id: null });
  });

  test("answers 409 and changes nothing when another clinic holds the bot user id", async () => {
    await exec("UPDATE organizations SET line_bot_user_id = 'U-bot-a' WHERE id = ?", orgB.id);
    const beforeA = await orgByChannel("chan-a");

    const response = await call("PUT", "/settings/line", { cookie: adminA, body: replacement });

    expect(response.status).toBe(409);
    expect(await orgByChannel("chan-a")).toEqual(beforeA);
  });

  test("a rejected token is still stored, flags the clinic, clears the basic id and answers 200", async () => {
    await exec("UPDATE organizations SET line_basic_id = '@old' WHERE id = ?", orgA.id);
    outcome = { kind: "rejected" };

    const response = await call("PUT", "/settings/line", { cookie: adminA, body: replacement });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ lineChannelId: "chan-a2", lineBasicId: null, lineTokenRejected: true });
    const read = await call("GET", "/settings", { cookie: adminA });
    expect(await read.json()).toMatchObject({ lineChannelId: "chan-a2", lineBasicId: null, lineTokenRejected: true });
    expect(await orgByChannel("chan-a2")).toMatchObject({ line_token_rejected: 1, line_basic_id: null });
    const reveal = await call("POST", "/settings/reveal-secret", { cookie: adminA });
    expect(await reveal.json()).toEqual({ channelSecret: "fake-secret-a2" });
  });

  test("answers 503 and stores nothing when LINE is unavailable", async () => {
    const before = await orgByChannel("chan-a");
    outcome = { kind: "unavailable" };

    const response = await call("PUT", "/settings/line", { cookie: adminA, body: replacement });

    expect(response.status).toBe(503);
    expect(await orgByChannel("chan-a")).toEqual(before);
  });

  test("answers 409 and changes neither clinic when another clinic holds the channel id", async () => {
    const beforeA = await orgByChannel("chan-a");
    const beforeB = await orgByChannel("chan-b");

    const response = await call("PUT", "/settings/line", { cookie: adminA, body: { ...replacement, lineChannelId: "chan-b" } });

    expect(response.status).toBe(409);
    expect(await orgByChannel("chan-a")).toEqual(beforeA);
    expect(await orgByChannel("chan-b")).toEqual(beforeB);
  });

  test("accepts the clinic's own current channel id", async () => {
    const response = await call("PUT", "/settings/line", { cookie: adminA, body: { ...replacement, lineChannelId: "chan-a" } });

    expect(response.status).toBe(200);
  });

  test("an over-long secret or token is refused with 400 without calling LINE or echoing the value", async () => {
    const canary = "leak-canary-".repeat(60);
    for (const field of ["lineChannelSecret", "lineChannelToken"]) {
      const response = await call("PUT", "/settings/line", { cookie: adminA, body: { ...replacement, [field]: canary } });
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain("leak-canary");
    }
    expect(checkedTokens).toEqual([]);
  });
});

describe("responses never carry credentials", () => {
  test("GET, PATCH and PUT bodies contain neither plaintext nor stored ciphertext", async () => {
    const stored = await orgByChannel("chan-a");
    const put = await call("PUT", "/settings/line", {
      cookie: adminA,
      body: { lineChannelId: "chan-a2", lineChannelSecret: "fake-secret-a2", lineChannelToken: "fake-token-a2" },
    });
    const after = await orgByChannel("chan-a2");
    const bodies = [
      await (await call("GET", "/settings", { cookie: adminA })).text(),
      await (await call("PATCH", "/settings", { cookie: adminA, body: { name: "Sweep" } })).text(),
      await put.text(),
    ];

    for (const body of bodies) {
      for (const leaked of [SECRET_A, TOKEN_A, "fake-secret-a2", "fake-token-a2", stored.line_channel_secret, stored.line_channel_token, after.line_channel_secret, after.line_channel_token]) {
        expect(body).not.toContain(leaked);
      }
    }
  });
});

describe("clinic isolation", () => {
  test("an admin of clinic A reads only clinic A even when clinic B is named in the query or body", async () => {
    const settings = await call("GET", `/settings?organizationId=${orgB.id}&lineChannelId=chan-b`, { cookie: adminA });
    const reveal = await call("POST", `/settings/reveal-secret?organizationId=${orgB.id}`, { cookie: adminA, body: { organizationId: orgB.id, id: orgB.id } });

    expect(await settings.json()).toMatchObject({ name: "Baan Suk Clinic", lineChannelId: "chan-a" });
    expect(await reveal.json()).toEqual({ channelSecret: SECRET_A });
  });

  test("a PATCH that names clinic B changes only clinic A", async () => {
    await call("PATCH", `/settings?organizationId=${orgB.id}`, { cookie: adminA, body: { name: "Only A", organizationId: orgB.id, id: orgB.id } });

    expect((await orgByChannel("chan-a")).name).toBe("Only A");
    expect((await orgByChannel("chan-b")).name).toBe("Other Clinic");
  });

  test("a PUT by clinic B never touches clinic A", async () => {
    await call("PUT", "/settings/line", {
      cookie: adminB,
      body: { lineChannelId: "chan-b2", lineChannelSecret: "s", lineChannelToken: "t", organizationId: orgA.id },
    });

    expect((await orgByChannel("chan-a")).line_channel_id).toBe("chan-a");
    expect((await orgByChannel("chan-b2")).id).toBe(orgB.id);
  });
});

describe("missing or malformed ENCRYPTION_KEY", () => {
  for (const [name, key] of [["missing", undefined], ["malformed", "not-a-key-AAAA"]] as const) {
    test(`a ${name} key fails routes that need it with a fixed log line and leaves /me working`, async () => {
      const env = key === undefined ? { ...local.env, SUPERADMIN_BOOTSTRAP_TOKEN: BOOTSTRAP_TOKEN } : { ...local.env, SUPERADMIN_BOOTSTRAP_TOKEN: BOOTSTRAP_TOKEN, ENCRYPTION_KEY: key };
      const keyless = makeHandler(env, fakeLine);
      const log = spyOn(console, "log");
      try {
        const me = await call("GET", "/me", { cookie: adminA, handler: keyless });
        const create = await call("POST", "/organizations", { bearer: BOOTSTRAP_TOKEN, handler: keyless, body: { ...clinicA, lineChannelId: "chan-x" } });
        const reveal = await call("POST", "/settings/reveal-secret", { cookie: adminA, handler: keyless });

        expect(me.status).toBe(200);
        expect(create.status).toBe(500);
        expect(reveal.status).toBe(500);
        const logged = log.mock.calls.join(" ");
        expect(logged).toContain("ENCRYPTION_KEY is missing or malformed");
        expect(logged).not.toContain("not-a-key");
      } finally {
        log.mockRestore();
      }
    });
  }
});

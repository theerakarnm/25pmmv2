import { Database } from "bun:sqlite";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { openLocalWorkerEnv } from "../apps/worker/src/local-d1.ts";
import { makeHandler } from "../apps/worker/src/worker.ts";
import { MigrationError, run } from "./migrate-from-postgres.ts";

const NOW_MS = 1_800_000_000_000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const NEXTAUTH_SECRET = "fake-nextauth-secret";
const KEY_BYTES = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const ENCRYPTION_KEY = btoa(String.fromCharCode(...KEY_BYTES));
const migrationsDir = join(import.meta.dir, "..", "packages", "db", "migrations");

function legacyEncrypt(plain: string, secret = NEXTAUTH_SECRET): string {
  const key = createHash("sha256").update(secret).digest();
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `${iv.toString("hex")}:${cipher.getAuthTag().toString("hex")}:${body.toString("hex")}`;
}

type Rows = Record<string, Record<string, unknown>[]>;

function fixture(): Rows {
  return {
    organizations: [
      { id: "org1", name: "Clinic A", line_channel_id: "100", line_channel_secret: legacyEncrypt("secret-a"), line_channel_token: legacyEncrypt("token-a"), timezone: null, created_at: 1000 },
      { id: "org2", name: "Clinic B", line_channel_id: "200", line_channel_secret: legacyEncrypt("secret-b"), line_channel_token: legacyEncrypt("token-b"), timezone: "Asia/Tokyo", created_at: "2000" },
    ],
    staff_users: [{ id: "s1", organization_id: "org1", email: "Admin@clinic.test", name: "Dr A", role: "ADMIN", created_at: 1500 }],
    users: [
      { id: "u1", organization_id: "org1", line_user_id: "Ushared", display_name: "Somchai", custom_name: null, picture_url: null, status: "ACTIVE", created_at: 1600 },
      { id: "u2", organization_id: "org2", line_user_id: "Ushared", display_name: "Somchai", custom_name: "Khun S", picture_url: "https://x.test/p.png", status: "BLOCKED", created_at: 1700 },
    ],
    protocols: [{ id: "p1", organization_id: "org1", name: "Post-op", condition: "knee", description: null, expiry_days: 30, created_at: 1800 }],
    protocol_details: [
      { id: "d1", protocol_id: "p1", order: 1, message_type: "TEXT", content: "it's ''q'' line1\nline2; -- ก็ได้ 'x'", repeat_type: "DAILY", send_time: "09:07", day_of_week: null, day_of_month: null, repeat_until: "PROTOCOL_EXPIRY", repeat_value: null },
      { id: "d2", protocol_id: "p1", order: 2, message_type: "VIDEO", content: "https://x.test/v.mp4", repeat_type: "ONCE", send_time: "10:00", day_of_week: null, day_of_month: null, repeat_until: "N_TIMES", repeat_value: "3" },
      { id: "d3", protocol_id: "p1", order: 3, message_type: "FLEX", content: "{\"type\":\"bubble\"}", repeat_type: "WEEKLY", send_time: "11:00", day_of_week: 2, day_of_month: null, repeat_until: "CUSTOM_DATE", repeat_value: "2027-01-01" },
    ],
    user_protocols: [{ id: "up1", user_id: "u1", protocol_id: "p1", applied_at: 1900, expires_at: 99000, status: "ACTIVE" }],
    scheduled_jobs: [
      { id: "j1", user_protocol_id: "up1", detail_id: "d1", scheduled_at: 2000, sent_at: 2100, status: "SENT", retry_count: 1, error_message: null },
      { id: "j2", user_protocol_id: "up1", detail_id: "d2", scheduled_at: 3000, sent_at: null, status: "FAILED", retry_count: 3, error_message: "boom" },
      { id: "j3", user_protocol_id: "up1", detail_id: "d3", scheduled_at: 4000, sent_at: null, status: "PENDING", retry_count: 0, error_message: null },
    ],
  };
}

function fakeReader(rows: Rows) {
  const statements: string[] = [];
  const reader = async (statement: string): Promise<readonly unknown[]> => {
    statements.push(statement);
    const table = /\bFROM (\w+)/.exec(statement)?.[1] ?? "";
    return rows[table] ?? [];
  };
  return { reader, statements };
}

type Result = { sql: string | null; statements: string[]; error: unknown; writes: number; printed: string[] };

async function exportSql(rows: Rows, secret = NEXTAUTH_SECRET, nowMs = NOW_MS): Promise<Result> {
  const { reader, statements } = fakeReader(rows);
  const result: Result = { sql: null, statements, error: undefined, writes: 0, printed: [] };
  try {
    await run({
      env: { DATABASE_URL: "fake://db", ENCRYPTION_KEY, NEXTAUTH_SECRET: secret },
      argv: ["out.sql"],
      reader,
      nowMs,
      print: (line) => result.printed.push(line),
      writeFile: async (_path, content) => {
        result.writes += 1;
        result.sql = content;
      },
    });
  } catch (error) {
    result.error = error;
  }
  return result;
}

function loadIntoD1(sql: string): Database {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const name of readdirSync(migrationsDir).filter((n) => n.endsWith(".sql")).sort()) {
    for (const part of readFileSync(join(migrationsDir, name), "utf8").split("--> statement-breakpoint")) db.exec(part);
  }
  db.exec(sql);
  return db;
}

async function success(rows: Rows = fixture()): Promise<{ db: Database; sql: string; statements: string[] }> {
  const result = await exportSql(rows);
  expect(result.error).toBeUndefined();
  const sql = result.sql ?? "";
  return { db: loadIntoD1(sql), sql, statements: result.statements };
}

function errorCode(result: Result): string {
  return result.error instanceof MigrationError ? result.error.message : "not a MigrationError";
}

const fromB64Url = (value: string): Uint8Array => {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/");
  return Uint8Array.from(atob(padded + "=".repeat((4 - (padded.length % 4)) % 4)), (c) => c.charCodeAt(0));
};

async function decryptV2(stored: string, column: string, orgId: string): Promise<string> {
  const bytes = fromB64Url(stored);
  const key = await crypto.subtle.importKey("raw", KEY_BYTES, "AES-GCM", false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: new TextEncoder().encode(`25pmm:${column}:${orgId}:v1`) }, key, bytes.slice(12));
  return new TextDecoder().decode(plain);
}

describe("migrate-from-postgres", () => {
  test("rows, foreign keys and epoch times land in D1", async () => {
    const { db } = await success();
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("SELECT id, timezone, created_at, key_version, line_basic_id, line_bot_user_id, line_token_rejected FROM organizations ORDER BY id").all()).toEqual([
      { id: "org1", timezone: "Asia/Bangkok", created_at: 1000, key_version: 1, line_basic_id: null, line_bot_user_id: null, line_token_rejected: 0 },
      { id: "org2", timezone: "Asia/Tokyo", created_at: 2000, key_version: 1, line_basic_id: null, line_bot_user_id: null, line_token_rejected: 0 },
    ]);
    expect(db.query("SELECT id, organization_id, email, password_hash, name, role, status, invite_expiry, last_sign_in, created_at FROM staff_users").all()).toEqual([
      { id: "s1", organization_id: "org1", email: "Admin@clinic.test", password_hash: null, name: "Dr A", role: "ADMIN", status: "INVITED", invite_expiry: NOW_MS + WEEK_MS, last_sign_in: null, created_at: 1500 },
    ]);
    expect(db.query("SELECT id, name, archived_at, expiry_days FROM protocols").all()).toEqual([{ id: "p1", name: "Post-op", archived_at: null, expiry_days: 30 }]);
    expect(db.query("SELECT id, \"order\", send_time, repeat_until, repeat_value, preview_url, alt_text, removed_at FROM protocol_details ORDER BY id").all()).toEqual([
      { id: "d1", order: 1, send_time: "09:07", repeat_until: "PROTOCOL_EXPIRY", repeat_value: null, preview_url: null, alt_text: null, removed_at: null },
      { id: "d2", order: 2, send_time: "10:00", repeat_until: "N_TIMES", repeat_value: "3", preview_url: "https://x.test/v.jpg", alt_text: null, removed_at: null },
      { id: "d3", order: 3, send_time: "11:00", repeat_until: "CUSTOM_DATE", repeat_value: "2027-01-01", preview_url: null, alt_text: "Notification", removed_at: null },
    ]);
    expect(db.query("SELECT id, user_id, protocol_id, applied_at, expires_at, status FROM user_protocols").all()).toEqual([
      { id: "up1", user_id: "u1", protocol_id: "p1", applied_at: 1900, expires_at: 99000, status: "ACTIVE" },
    ]);
    expect(db.query("SELECT id, user_protocol_id, detail_id, status, scheduled_at, queued_at, sent_at, attempt_count, last_error FROM scheduled_jobs ORDER BY id").all()).toEqual([
      { id: "j1", user_protocol_id: "up1", detail_id: "d1", status: "SENT", scheduled_at: 2000, queued_at: null, sent_at: 2100, attempt_count: 1, last_error: null },
      { id: "j2", user_protocol_id: "up1", detail_id: "d2", status: "FAILED", scheduled_at: 3000, queued_at: null, sent_at: null, attempt_count: 3, last_error: "boom" },
      { id: "j3", user_protocol_id: "up1", detail_id: "d3", status: "PENDING", scheduled_at: 4000, queued_at: null, sent_at: null, attempt_count: 0, last_error: null },
    ]);
  });

  test("no rows or INSERT for sessions, webhook_events, audit_logs", async () => {
    const { db, sql } = await success();
    for (const table of ["sessions", "webhook_events", "audit_logs"]) {
      expect(db.query(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
      expect(sql).not.toContain(`INSERT INTO "${table}"`);
    }
    expect(sql).not.toMatch(/\b(BEGIN|COMMIT)\b/);
  });

  test("the same line_user_id in two clinics gives two users", async () => {
    const { db } = await success();
    expect(db.query("SELECT organization_id, line_user_id, custom_name, status FROM users ORDER BY id").all()).toEqual([
      { organization_id: "org1", line_user_id: "Ushared", custom_name: null, status: "ACTIVE" },
      { organization_id: "org2", line_user_id: "Ushared", custom_name: "Khun S", status: "BLOCKED" },
    ]);
  });

  test("emails equal after lowercasing are refused", async () => {
    const rows = fixture();
    rows.staff_users = [...(rows.staff_users ?? []), { id: "s2", organization_id: "org2", email: "admin@clinic.test", name: "Dr B", role: "STAFF", created_at: 1 }];
    const result = await exportSql(rows);
    expect(errorCode(result)).toBe("DUPLICATE_STAFF_EMAIL: email=admin@clinic.test");
    expect(result.writes).toBe(0);
  });

  test("job snapshot takes the current detail type and content, with the preview and alt text the legacy send derived", async () => {
    const rows = fixture();
    const { db } = await success(rows);
    expect(db.query("SELECT id, message_type, content, preview_url, alt_text FROM scheduled_jobs ORDER BY id").all()).toEqual([
      { id: "j1", message_type: "TEXT", content: "it's ''q'' line1\nline2; -- ก็ได้ 'x'", preview_url: null, alt_text: null },
      { id: "j2", message_type: "VIDEO", content: "https://x.test/v.mp4", preview_url: "https://x.test/v.jpg", alt_text: null },
      { id: "j3", message_type: "FLEX", content: "{\"type\":\"bubble\"}", preview_url: null, alt_text: "Notification" },
    ]);
  });

  test("a .MOV video derives a .jpg preview regardless of case", async () => {
    const rows = fixture();
    const detail = rows.protocol_details?.[1];
    if (detail === undefined) throw new Error("fixture");
    detail.content = "https://x.test/clip.v2.MOV";
    const { db } = await success(rows);
    expect(db.query("SELECT preview_url FROM protocol_details WHERE id = 'd2'").get()).toEqual({ preview_url: "https://x.test/clip.v2.jpg" });
    expect(db.query("SELECT preview_url FROM scheduled_jobs WHERE id = 'j2'").get()).toEqual({ preview_url: "https://x.test/clip.v2.jpg" });
  });

  test("video details whose content cannot give a preview are refused, naming every one, and nothing is written", async () => {
    const rows = fixture();
    const [, video, flex] = rows.protocol_details ?? [];
    if (video === undefined || flex === undefined) throw new Error("fixture");
    video.content = "https://secret.test/stream.m3u8";
    rows.protocol_details = [
      ...(rows.protocol_details ?? []),
      { ...video, id: "d4", order: 4, content: "https://secret.test/movie.webm" },
      { ...video, id: "d5", order: 5, content: "https://secret.test/ok.mp4" },
    ];
    const result = await exportSql(rows);
    expect(result.error).toBeInstanceOf(MigrationError);
    expect((result.error as MigrationError).code).toBe("VIDEO_PREVIEW_UNDERIVABLE");
    const message = (result.error as MigrationError).message;
    expect(message).toContain("d2");
    expect(message).toContain("d4");
    expect(message).not.toContain("d5");
    expect(message).toMatch(/fix .*content.*legacy.*rerun/i);
    expect(message).not.toContain("secret.test");
    expect(result.writes).toBe(0);
    expect(result.printed).toEqual([]);
  });

  test("a job whose detail is missing fails with ids", async () => {
    const rows = fixture();
    rows.protocol_details = (rows.protocol_details ?? []).filter((d) => d.id !== "d3");
    const result = await exportSql(rows);
    expect(errorCode(result)).toBe("MISSING_DETAIL: job=j3 detail=d3");
    expect(result.writes).toBe(0);
  });

  test("both LINE credentials decrypt with the v2 key and AAD", async () => {
    const { db } = await success();
    const org = db.query("SELECT line_channel_secret AS s, line_channel_token AS t, key_version FROM organizations WHERE id = 'org2'").get();
    const row = org as { s: string; t: string; key_version: number };
    expect(row.key_version).toBe(1);
    expect(await decryptV2(row.s, "line_channel_secret", "org2")).toBe("secret-b");
    expect(await decryptV2(row.t, "line_channel_token", "org2")).toBe("token-b");
  });

  test("unreadable legacy ciphertext writes nothing", async () => {
    const wrongSecret = await exportSql(fixture(), "another-secret");
    expect(errorCode(wrongSecret)).toBe("LINE_CREDENTIAL_UNREADABLE: column=line_channel_secret org=org1");
    expect(wrongSecret.writes).toBe(0);

    const tampered = fixture();
    const org = tampered.organizations?.[1];
    if (org === undefined) throw new Error("fixture");
    const parts = String(org.line_channel_token).split(":");
    org.line_channel_token = `${parts[0]}:${parts[1]}:${"00".repeat(parts[2]?.length ? parts[2].length / 2 : 1)}`;
    const result = await exportSql(tampered);
    expect(errorCode(result)).toBe("LINE_CREDENTIAL_UNREADABLE: column=line_channel_token org=org2");
    expect(result.writes).toBe(0);

    const malformed = fixture();
    const first = malformed.organizations?.[0];
    if (first === undefined) throw new Error("fixture");
    first.line_channel_secret = "abc:def";
    expect(errorCode(await exportSql(malformed))).toBe("LINE_CREDENTIAL_UNREADABLE: column=line_channel_secret org=org1");
  });

  test("only SELECT statements read only the seven legacy tables", async () => {
    const { statements } = await success();
    expect(statements).toHaveLength(7);
    for (const statement of statements) {
      expect(statement.startsWith("SELECT ")).toBe(true);
      expect(statement).not.toMatch(/\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|BEGIN|SET)\b/i);
      expect(statement).not.toMatch(/SELECT \*/);
    }
    const tables = statements.map((s) => /\bFROM (\w+)/.exec(s)?.[1]).sort();
    expect(tables).toEqual(["organizations", "protocol_details", "protocols", "scheduled_jobs", "staff_users", "user_protocols", "users"]);
  });

  test("tricky content round-trips exactly", async () => {
    const tricky = "a'b''c\nd;e--f ภาษาไทย";
    const rows = fixture();
    const detail = rows.protocol_details?.[0];
    if (detail === undefined) throw new Error("fixture");
    detail.content = tricky;
    const { db } = await success(rows);
    expect(db.query("SELECT content FROM protocol_details WHERE id = 'd1'").get()).toEqual({ content: tricky });
    expect(db.query("SELECT content FROM scheduled_jobs WHERE id = 'j1'").get()).toEqual({ content: tricky });
  });

  test("bad data is refused with the offending name", async () => {
    const emptyName = fixture();
    const staff = emptyName.staff_users?.[0];
    if (staff === undefined) throw new Error("fixture");
    staff.name = "  ";
    expect(errorCode(await exportSql(emptyName))).toBe("EMPTY_STAFF_NAME: staff=s1");

    const badStatus = fixture();
    const user = badStatus.users?.[0];
    if (user === undefined) throw new Error("fixture");
    user.status = "DELETED";
    expect(errorCode(await exportSql(badStatus))).toBe("UNKNOWN_ENUM_VALUE: users.status value=DELETED id=u1");

    const badZone = fixture();
    const org = badZone.organizations?.[0];
    if (org === undefined) throw new Error("fixture");
    org.timezone = "Europe/Paris";
    expect(errorCode(await exportSql(badZone))).toBe("UNSUPPORTED_TIMEZONE: value=Europe/Paris org=org1");
  });

  test("an empty timezone becomes Asia/Bangkok", async () => {
    const rows = fixture();
    const org = rows.organizations?.[1];
    if (org === undefined) throw new Error("fixture");
    org.timezone = "";
    const { db } = await success(rows);
    expect(db.query("SELECT timezone FROM organizations WHERE id = 'org2'").get()).toEqual({ timezone: "Asia/Bangkok" });
  });

  test("missing env and a bad encryption key are refused", async () => {
    const { reader } = fakeReader(fixture());
    const nowMs = NOW_MS;
    const print = () => {};
    const base = { DATABASE_URL: "fake://db", ENCRYPTION_KEY, NEXTAUTH_SECRET };
    const writeFile = async () => {};
    await expect(run({ env: { ...base, NEXTAUTH_SECRET: undefined }, argv: ["o.sql"], reader, nowMs, print, writeFile })).rejects.toThrow("MISSING_ENV: NEXTAUTH_SECRET");
    await expect(run({ env: { ...base, ENCRYPTION_KEY: "short" }, argv: ["o.sql"], reader, nowMs, print, writeFile })).rejects.toThrow("INVALID_ENV: ENCRYPTION_KEY");
    await expect(run({ env: base, argv: [], reader, nowMs, print, writeFile })).rejects.toThrow("MISSING_ARGUMENT");
  });

  test("migrated staff cannot sign in until they set a password with the printed token", async () => {
    const rows = fixture();
    const detail = rows.protocol_details?.[0];
    if (detail === undefined) throw new Error("fixture");
    detail.content = "plain line";
    rows.staff_users = [{ ...(rows.staff_users?.[0] ?? {}), password_hash: "$2a$10$legacyhash" }];
    const result = await exportSql(rows, NEXTAUTH_SECRET, Date.now());
    expect(result.error).toBeUndefined();
    const sql = result.sql ?? "";
    const line = result.printed[0] ?? "";
    expect(result.printed).toHaveLength(1);
    expect(line).toMatch(/^s1 \/staff\/set-password\?token=[A-Za-z0-9_-]{43}$/);
    const token = new URL(line.split(" ")[1] ?? "", "https://api.test").searchParams.get("token") ?? "";
    expect(sql).not.toContain(token);
    expect(sql).not.toContain("$2");

    const local = await openLocalWorkerEnv();
    try {
      for (const statement of sql.split("\n").filter((entry) => entry !== "")) await local.env.DB.prepare(statement).run();
      const handler = makeHandler(local.env);
      const post = (route: string, body: unknown) =>
        handler(new Request(`https://api.test${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
      const password = "correct horse battery";
      expect((await post("/sign-in", { email: "Admin@clinic.test", password })).status).toBe(401);
      expect((await post("/staff/set-password", { token, password })).status).toBe(204);
      expect((await post("/sign-in", { email: "Admin@clinic.test", password })).status).toBe(204);
    } finally {
      await local.dispose();
    }
  }, 30_000);

  test("nothing is printed when the SQL write fails", async () => {
    const printed: string[] = [];
    const { reader } = fakeReader(fixture());
    const failure = run({
      env: { DATABASE_URL: "fake://db", ENCRYPTION_KEY, NEXTAUTH_SECRET },
      argv: ["out.sql"],
      reader,
      nowMs: NOW_MS,
      print: (line) => printed.push(line),
      writeFile: async () => {
        throw new Error("disk full");
      },
    });
    await expect(failure).rejects.toThrow("disk full");
    expect(printed).toEqual([]);
  });
});

import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, test } from "bun:test";
import type { JobStatus } from "@25pmm/core/expiry";
import type { RepeatType, RepeatUntil, Timezone } from "@25pmm/core/schedule";

const migrationsDir = join(import.meta.dir, "..", "migrations");

function readMigrations(): string[] {
  const files = readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  expect(files.length).toBeGreaterThan(0);
  return files.map((name) => readFileSync(join(migrationsDir, name), "utf8"));
}

let db: Database;

beforeEach(() => {
  db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const sql of readMigrations()) db.exec(sql);
});

function insertOrg(id: string, channelId: string, timezone?: string): void {
  if (timezone === undefined) {
    db.run(
      "INSERT INTO organizations (id, name, line_channel_id, line_channel_secret, line_channel_token, key_version, created_at) VALUES (?, 'Clinic', ?, 'enc-s', 'enc-t', 1, 1000)",
      [id, channelId],
    );
    return;
  }
  db.run(
    "INSERT INTO organizations (id, name, line_channel_id, line_channel_secret, line_channel_token, key_version, timezone, created_at) VALUES (?, 'Clinic', ?, 'enc-s', 'enc-t', 1, ?, 1000)",
    [id, channelId, timezone],
  );
}

function insertStaff(id: string, status: string, passwordHash: string | null): void {
  db.run(
    "INSERT INTO staff_users (id, organization_id, email, password_hash, name, role, status, created_at) VALUES (?, 'org1', ?, ?, 'Somchai', 'ADMIN', ?, 1000)",
    [id, `${id}@example.com`, passwordHash, status],
  );
}

function insertPatient(id: string, orgId: string, lineUserId: string): void {
  db.run(
    "INSERT INTO users (id, organization_id, line_user_id, display_name, status, created_at) VALUES (?, ?, ?, 'Nok', 'ACTIVE', 1000)",
    [id, orgId, lineUserId],
  );
}

function insertProtocol(): void {
  db.run(
    "INSERT INTO protocols (id, organization_id, name, condition, expiry_days, created_at) VALUES ('p1', 'org1', 'Knee', 'Knee surgery', 30, 1000)",
  );
}

function insertDetail(id: string, overrides: { repeatType?: string; repeatUntil?: string; altText?: string | null } = {}): void {
  db.run(
    'INSERT INTO protocol_details (id, protocol_id, "order", message_type, content, repeat_type, send_time, repeat_until, alt_text) VALUES (?, \'p1\', 1, \'FLEX\', \'{}\', ?, \'09:05\', ?, ?)',
    [id, overrides.repeatType ?? "DAILY", overrides.repeatUntil ?? "PROTOCOL_EXPIRY", overrides.altText ?? null],
  );
}

function insertAppliedProtocol(): void {
  insertPatient("u1", "org1", "U-line-1");
  insertProtocol();
  insertDetail("d1");
  db.run(
    "INSERT INTO user_protocols (id, user_id, protocol_id, applied_at, expires_at, status) VALUES ('up1', 'u1', 'p1', 1000, 2000, 'ACTIVE')",
  );
}

function insertJob(id: string, status: string, altText: string | null = null): void {
  db.run(
    "INSERT INTO scheduled_jobs (id, user_protocol_id, detail_id, message_type, content, alt_text, status, scheduled_at) VALUES (?, 'up1', 'd1', 'FLEX', '{}', ?, ?, 5000)",
    [id, altText, status],
  );
}

function insertEvent(id: string, orgId: string, lineEventId: string): void {
  db.run(
    "INSERT INTO webhook_events (id, organization_id, line_event_id, event_type, received_at) VALUES (?, ?, ?, 'follow', 1000)",
    [id, orgId, lineEventId],
  );
}

describe("patients", () => {
  test("the same LINE user id twice in one clinic is rejected", () => {
    insertOrg("org1", "c1");
    insertPatient("u1", "org1", "U-line-1");
    expect(() => insertPatient("u2", "org1", "U-line-1")).toThrow(
      "UNIQUE constraint failed: users.organization_id, users.line_user_id",
    );
  });

  test("the same LINE user id in a second clinic is accepted", () => {
    insertOrg("org1", "c1");
    insertOrg("org2", "c2");
    insertPatient("u1", "org1", "U-line-1");
    insertPatient("u2", "org2", "U-line-1");
    expect(db.query("SELECT count(*) AS n FROM users").get()).toEqual({ n: 2 });
  });
});

describe("webhook events", () => {
  test("the same LINE event id twice in one clinic is rejected", () => {
    insertOrg("org1", "c1");
    insertEvent("e1", "org1", "evt-1");
    expect(() => insertEvent("e2", "org1", "evt-1")).toThrow(
      "UNIQUE constraint failed: webhook_events.organization_id, webhook_events.line_event_id",
    );
  });

  test("the same LINE event id in a second clinic is accepted", () => {
    insertOrg("org1", "c1");
    insertOrg("org2", "c2");
    insertEvent("e1", "org1", "evt-1");
    insertEvent("e2", "org2", "evt-1");
    expect(db.query("SELECT count(*) AS n FROM webhook_events").get()).toEqual({ n: 2 });
  });
});

describe("scheduled jobs", () => {
  beforeEach(() => {
    insertOrg("org1", "c1");
    insertAppliedProtocol();
  });

  test("the QUEUED status is accepted", () => {
    insertJob("j1", "QUEUED");
    expect(db.query("SELECT status FROM scheduled_jobs WHERE id = 'j1'").get()).toEqual({ status: "QUEUED" });
  });

  test("an unknown status is rejected by the status check", () => {
    expect(() => insertJob("j1", "RUNNING")).toThrow("CHECK constraint failed: scheduled_jobs_status_check");
  });

  test("a new job starts with zero attempts", () => {
    insertJob("j1", "PENDING");
    expect(db.query("SELECT attempt_count FROM scheduled_jobs WHERE id = 'j1'").get()).toEqual({ attempt_count: 0 });
  });

  test("alt text of 400 Thai characters is accepted and 401 is rejected", () => {
    insertJob("j1", "PENDING", "\u0e01".repeat(400));
    expect(() => insertJob("j2", "PENDING", "\u0e01".repeat(401))).toThrow("CHECK constraint failed: scheduled_jobs_alt_text_check");
  });
});

describe("protocol details", () => {
  test("alt text of 400 Thai characters is accepted and 401 is rejected", () => {
    insertOrg("org1", "c1");
    insertProtocol();
    insertDetail("d1", { altText: "\u0e01".repeat(400) });
    expect(() => insertDetail("d2", { altText: "\u0e01".repeat(401) })).toThrow("CHECK constraint failed: protocol_details_alt_text_check");
  });
});

describe("protocol details removal", () => {
  test("a new detail is live, and removal is recorded on the row because jobs keep pointing at it", () => {
    insertOrg("org1", "c1");
    insertAppliedProtocol();
    expect(db.query("SELECT removed_at FROM protocol_details WHERE id = 'd1'").get()).toEqual({ removed_at: null });
    db.run("UPDATE protocol_details SET removed_at = 5000 WHERE id = 'd1'");
    expect(db.query("SELECT removed_at FROM protocol_details WHERE id = 'd1'").get()).toEqual({ removed_at: 5000 });
  });
});

describe("staff", () => {
  beforeEach(() => insertOrg("org1", "c1"));

  test("an ACTIVE staff member without a password hash is rejected", () => {
    expect(() => insertStaff("s1", "ACTIVE", null)).toThrow("CHECK constraint failed: staff_users_active_has_password_check");
  });

  test("an INVITED staff member without a password hash is accepted", () => {
    insertStaff("s1", "INVITED", null);
    expect(db.query("SELECT status FROM staff_users WHERE id = 's1'").get()).toEqual({ status: "INVITED" });
  });
});

describe("organizations", () => {
  test("a clinic inserted without a timezone gets Asia/Bangkok", () => {
    insertOrg("org1", "c1");
    expect(db.query("SELECT timezone FROM organizations WHERE id = 'org1'").get()).toEqual({ timezone: "Asia/Bangkok" });
  });

  test("a clinic inserted without the rejected-token flag has it cleared, and the flag column accepts a set value", () => {
    insertOrg("org1", "c1");
    expect(db.query("SELECT line_token_rejected FROM organizations WHERE id = 'org1'").get()).toEqual({ line_token_rejected: 0 });
    db.run("UPDATE organizations SET line_token_rejected = 1 WHERE id = 'org1'");
    expect(db.query("SELECT line_token_rejected FROM organizations WHERE id = 'org1'").get()).toEqual({ line_token_rejected: 1 });
  });

  test("a timezone outside the three supported ones is rejected", () => {
    expect(() => insertOrg("org1", "c1", "Europe/London")).toThrow("CHECK constraint failed: organizations_timezone_check");
  });
});

describe("keys and foreign keys", () => {
  test("a NULL primary key is rejected", () => {
    expect(() =>
      db.run(
        "INSERT INTO organizations (id, name, line_channel_id, line_channel_secret, line_channel_token, key_version, created_at) VALUES (NULL, 'Clinic', 'c1', 's', 't', 1, 1000)",
      ),
    ).toThrow("NOT NULL constraint failed: organizations.id");
  });

  test("every table declares its id as text PRIMARY KEY NOT NULL", () => {
    const sql = readMigrations().join("\n");
    const declared = sql.match(/`id` text PRIMARY KEY NOT NULL/g) ?? [];
    const allKeys = sql.match(/PRIMARY KEY/g) ?? [];
    expect(declared).toHaveLength(10);
    expect(allKeys).toHaveLength(10);
  });

  test("deleting a clinic that still has patients is rejected", () => {
    insertOrg("org1", "c1");
    insertPatient("u1", "org1", "U-line-1");
    expect(() => db.run("DELETE FROM organizations WHERE id = 'org1'")).toThrow("FOREIGN KEY constraint failed");
  });
});

describe("values defined by core", () => {
  const jobStatuses: Record<JobStatus, true> = { PENDING: true, QUEUED: true, SENT: true, FAILED: true, SKIPPED: true };
  const timezones: Record<Timezone, true> = { "Asia/Bangkok": true, "Asia/Singapore": true, "Asia/Tokyo": true };
  const repeatTypes: Record<RepeatType, true> = { ONCE: true, DAILY: true, WEEKLY: true, MONTHLY: true };
  const repeatUntils: Record<RepeatUntil, true> = { PROTOCOL_EXPIRY: true, N_TIMES: true, CUSTOM_DATE: true };

  test("the database accepts every job status core knows", () => {
    insertOrg("org1", "c1");
    insertAppliedProtocol();
    Object.keys(jobStatuses).forEach((status, i) => insertJob(`j${i}`, status));
    expect(db.query("SELECT count(*) AS n FROM scheduled_jobs").get()).toEqual({ n: 5 });
  });

  test("the database accepts every timezone core knows", () => {
    Object.keys(timezones).forEach((tz, i) => insertOrg(`org${i}`, `c${i}`, tz));
    expect(db.query("SELECT count(*) AS n FROM organizations").get()).toEqual({ n: 3 });
  });

  test("the database accepts every repeat type and repeat until core knows", () => {
    insertOrg("org1", "c1");
    insertProtocol();
    Object.keys(repeatTypes).forEach((repeatType, i) => insertDetail(`t${i}`, { repeatType }));
    Object.keys(repeatUntils).forEach((repeatUntil, i) => insertDetail(`u${i}`, { repeatUntil }));
    expect(db.query("SELECT count(*) AS n FROM protocol_details").get()).toEqual({ n: 7 });
  });
});

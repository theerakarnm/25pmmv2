import { exec, seedApplication, seedJob, seedProtocol, seedUser } from "../../worker/src/test-support.ts";
import { PINNED_NOW } from "./server.ts";

const DAY = 86_400_000;

// Same fixture hashes and passwords as apps/worker/src/auth.test.ts.
const ADMIN_HASH = "pbkdf2-sha256$100000$MDEyMzQ1Njc4OWFiY2RlZg$EeRRL_0eJjNchuYJtnNV223g1evHP_1uWEIvslBdKnU";
const STAFF_HASH = "pbkdf2-sha256$100000$ZmVkY2JhOTg3NjU0MzIxMA$oFxGBLlFdkSxE6za2Mk4XKhfncji6sQyOxkhn5GMF-c";
export const ADMIN_LOGIN = { email: "admin@clinic.test", password: "correct-horse-battery" } as const;
export const STAFF_LOGIN = { email: "nurse@clinic.test", password: "staff-password-two" } as const;

/** 14:30 in Asia/Tokyo on the pinned day; 21:30 the evening before in Los Angeles. */
export const PENDING_TODAY_AT = Date.parse("2026-12-02T05:30:00Z");

async function seedStaff(db: D1Database, id: string, email: string, name: string, role: "ADMIN" | "STAFF", status: "ACTIVE" | "INVITED", createdAt: number, lastSignIn: number | null) {
  const hash = status === "ACTIVE" ? (role === "ADMIN" ? ADMIN_HASH : STAFF_HASH) : null;
  await exec(
    db,
    "INSERT INTO staff_users (id, organization_id, email, password_hash, name, role, status, last_sign_in, created_at) VALUES (?, 'org1', ?, ?, ?, ?, ?, ?, ?)",
    id,
    email,
    hash,
    name,
    role,
    status,
    lastSignIn,
    createdAt,
  );
}

async function seedPatients(db: D1Database) {
  await seedUser(db, "org1", "p1");
  await seedUser(db, "org1", "p2");
  await seedUser(db, "org1", "p3", { status: "BLOCKED" });
  // 2026-11-20 16:30 UTC is 21 Nov 01:30 in Tokyo, so a browser-zone render would show 20 Nov.
  await exec(db, "UPDATE users SET created_at = ? WHERE id = 'p1'", Date.parse("2026-11-20T16:30:00Z"));
}

async function seedProtocols(db: D1Database) {
  await seedProtocol(db, "org1", "pa");
  await seedProtocol(db, "org1", "pb");
  await seedProtocol(db, "org1", "pz");
  // The only message is a one-off on a date long past, so the schedule engine yields no sends.
  await exec(db, "UPDATE protocol_details SET repeat_type = 'ONCE', repeat_value = '2020-01-01' WHERE protocol_id = 'pz'");
}

async function seedActivity(db: D1Database) {
  const applied = PINNED_NOW - 7 * DAY;
  const expires = PINNED_NOW + 23 * DAY;
  await seedApplication(db, "a1", "p1", "pa", { appliedAt: applied, expiresAt: expires });
  await seedApplication(db, "a2", "p1", "pb", { appliedAt: applied, expiresAt: expires });
  await seedJob(db, "j-pending", "a1", PENDING_TODAY_AT);
  await seedJob(db, "j-tomorrow", "a2", PENDING_TODAY_AT + DAY);
  for (const [id, daysAgo] of [["j-sent-1", 1], ["j-sent-2", 2], ["j-sent-3", 3]] as const) {
    const at = PINNED_NOW - daysAgo * DAY;
    await seedJob(db, id, "a1", at, { status: "SENT", sentAt: at });
  }
}

export async function seedFixture(db: D1Database): Promise<void> {
  await exec(
    db,
    "INSERT INTO organizations (id, name, line_channel_id, line_channel_secret, line_channel_token, key_version, created_at, timezone) VALUES ('org1', 'Baan Suk Clinic', 'chan-1', 'FAKE-CIPHERTEXT-SECRET', 'FAKE-CIPHERTEXT-TOKEN', 1, 1000, 'Asia/Tokyo')",
  );
  await seedStaff(db, "staff-admin", ADMIN_LOGIN.email, "Somchai Admin", "ADMIN", "ACTIVE", 1000, null);
  // Two days before the pinned clock, so "Last sign-in" renders a date.
  await seedStaff(db, "staff-nurse", STAFF_LOGIN.email, "Malee Nurse", "STAFF", "ACTIVE", 1000, PINNED_NOW - 2 * DAY);
  // 2026-11-28 15:30 UTC is 29 Nov 00:30 in Tokyo.
  await seedStaff(db, "staff-invited", "invited@clinic.test", "Pim Invited", "STAFF", "INVITED", Date.parse("2026-11-28T15:30:00Z"), null);
  await seedPatients(db);
  await seedProtocols(db);
  await seedActivity(db);
}

import { Effect, Layer } from "effect";
import { Clock, Crypto, CryptoLive } from "./services.ts";

/** A clock that never moves, for tests that need a known "today". */
export const fixedClock = (nowMs: number) => Layer.succeed(Clock, { nowMs: Effect.succeed(nowMs) });

export type Caller = (method: string, path: string, cookie?: string, body?: unknown) => Promise<Response>;

export function callerFor(handler: (request: Request) => Promise<Response>): Caller {
  return (method, path, cookie, body) => {
    const headers = new Headers({ "content-type": "application/json" });
    if (cookie !== undefined) headers.set("cookie", cookie);
    const init: RequestInit = { method, headers };
    if (body !== undefined) init.body = JSON.stringify(body);
    return handler(new Request(`https://api.test${path}`, init));
  };
}

export type SqlParam = string | number | null;

export async function exec(db: D1Database, sql: string, ...params: SqlParam[]): Promise<void> {
  await db.prepare(sql).bind(...params).run();
}

export async function rows<Row>(db: D1Database, sql: string, ...params: SqlParam[]): Promise<Row[]> {
  const result = await db.prepare(sql).bind(...params).all<Row>();
  return result.results;
}

const sha256Hex = (value: string) => Effect.runPromise(Effect.flatMap(Crypto, (crypto) => crypto.sha256Hex(value)).pipe(Effect.provide(CryptoLive)));

export async function seedOrg(db: D1Database, id: string): Promise<void> {
  await exec(
    db,
    "INSERT INTO organizations (id, name, line_channel_id, line_channel_secret, line_channel_token, key_version, created_at) VALUES (?, ?, ?, 'x', 'x', 1, 1000)",
    id,
    `Clinic ${id}`,
    `chan-${id}`,
  );
}

/** Returns the cookie header of a signed-in member of the clinic. */
export async function seedStaff(db: D1Database, orgId: string, id: string, role: "ADMIN" | "STAFF"): Promise<string> {
  await exec(
    db,
    "INSERT INTO staff_users (id, organization_id, email, password_hash, name, role, status, created_at) VALUES (?, ?, ?, 'unused', ?, ?, 'ACTIVE', 1000)",
    id,
    orgId,
    `${id}@clinic.test`,
    id,
    role,
  );
  await exec(db, "INSERT INTO sessions (id, staff_user_id, session_id_hash, expires_at) VALUES (?, ?, ?, 99999999999999)", `s-${id}`, id, await sha256Hex(`token-${id}`));
  return `__Host-sid=token-${id}`;
}

export async function seedUser(db: D1Database, orgId: string, id: string, over: { customName?: string | null; status?: "ACTIVE" | "BLOCKED" } = {}): Promise<void> {
  const { customName = null, status = "ACTIVE" } = over;
  await exec(
    db,
    "INSERT INTO users (id, organization_id, line_user_id, display_name, custom_name, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 1000)",
    id,
    orgId,
    `line-${id}`,
    `Line ${id}`,
    customName,
    status,
  );
}

/** Inserts the protocol and one template message, `detail-<id>`, that its jobs point at. */
export async function seedProtocol(db: D1Database, orgId: string, id: string, over: { name?: string; archivedAt?: number | null } = {}): Promise<void> {
  const { name = `Protocol ${id}`, archivedAt = null } = over;
  await exec(db, "INSERT INTO protocols (id, organization_id, name, condition, expiry_days, archived_at, created_at) VALUES (?, ?, ?, 'condition', 30, ?, 1000)", id, orgId, name, archivedAt);
  await exec(
    db,
    "INSERT INTO protocol_details (id, protocol_id, \"order\", message_type, content, repeat_type, send_time, repeat_until) VALUES (?, ?, 1, 'TEXT', 'template content', 'DAILY', '09:00', 'PROTOCOL_EXPIRY')",
    `detail-${id}`,
    id,
  );
}

export async function seedApplication(
  db: D1Database,
  id: string,
  userId: string,
  protocolId: string,
  over: { status?: "ACTIVE" | "COMPLETED" | "CANCELLED"; appliedAt?: number; expiresAt?: number } = {},
): Promise<void> {
  const { status = "ACTIVE", appliedAt = 1000, expiresAt = 99_999_999_999_999 } = over;
  await exec(db, "INSERT INTO user_protocols (id, user_id, protocol_id, applied_at, expires_at, status) VALUES (?, ?, ?, ?, ?, ?)", id, userId, protocolId, appliedAt, expiresAt, status);
}

export type SeedJobOptions = {
  readonly status?: "PENDING" | "QUEUED" | "SENT" | "FAILED" | "SKIPPED";
  readonly messageType?: "TEXT" | "IMAGE" | "VIDEO" | "FLEX";
  readonly content?: string;
  readonly previewUrl?: string | null;
  readonly altText?: string | null;
  readonly sentAt?: number | null;
  readonly lastError?: string | null;
};

/** Message fields are set on the job itself, so a test can tell the snapshot from its template. */
export async function seedJob(db: D1Database, id: string, applicationId: string, scheduledAt: number, over: SeedJobOptions = {}): Promise<void> {
  const { status = "PENDING", messageType = "TEXT", content = `snapshot ${id}`, previewUrl = null, altText = null, sentAt = null, lastError = null } = over;
  await exec(
    db,
    `INSERT INTO scheduled_jobs (id, user_protocol_id, detail_id, message_type, content, preview_url, alt_text, status, scheduled_at, sent_at, last_error)
     SELECT ?, ?, 'detail-' || protocol_id, ?, ?, ?, ?, ?, ?, ?, ? FROM user_protocols WHERE id = ?`,
    id,
    applicationId,
    messageType,
    content,
    previewUrl,
    altText,
    status,
    scheduledAt,
    sentAt,
    lastError,
    applicationId,
  );
}

export type D1Spy = {
  readonly db: D1Database;
  /** Statements run on their own, not inside a batch. */
  readonly direct: string[];
  /** Statement count of each batch call. */
  readonly batches: number[];
};

const DIRECT_METHODS = new Set<string | symbol>(["run", "all", "first", "raw"]);

/** Wraps a D1 database to record how statements reach it. */
export function spyOnD1(target: D1Database): D1Spy {
  const direct: string[] = [];
  const batches: number[] = [];
  const spyStatement = (statement: D1PreparedStatement, sql: string): D1PreparedStatement =>
    new Proxy(statement, {
      get(inner, property) {
        const value: unknown = Reflect.get(inner, property);
        if (typeof value !== "function") return value;
        if (property === "bind") return (...params: unknown[]) => spyStatement(inner.bind(...params), sql);
        if (DIRECT_METHODS.has(property)) {
          return (...args: unknown[]) => {
            direct.push(sql);
            return value.apply(inner, args);
          };
        }
        return value.bind(inner);
      },
    });
  const db = new Proxy(target, {
    get(inner, property) {
      const value: unknown = Reflect.get(inner, property);
      if (typeof value !== "function") return value;
      if (property === "prepare") return (sql: string) => spyStatement(inner.prepare(sql), sql);
      if (property === "batch") {
        return (statements: D1PreparedStatement[]) => {
          batches.push(statements.length);
          return inner.batch(statements);
        };
      }
      return value.bind(inner);
    },
  });
  return { db, direct, batches };
}

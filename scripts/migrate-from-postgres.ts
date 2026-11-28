import { writeFile } from "node:fs/promises";
import { SQL } from "bun";
import { INVITE_TTL_MS, issueInvite } from "../apps/worker/src/staff.ts";
import {
  appliedProtocolStatuses,
  jobStatuses,
  messageTypes,
  patientStatuses,
  repeatTypes,
  repeatUntils,
  staffRoles,
  timezones,
} from "../packages/db/src/schema.ts";

export class MigrationError extends Error {
  constructor(
    readonly code: string,
    readonly detail: string,
  ) {
    super(`${code}: ${detail}`);
  }
}

export type Reader = (statement: string) => Promise<readonly unknown[]>;
export type WriteFile = (path: string, content: string) => Promise<void>;
export type RunInput = {
  readonly env: Record<string, string | undefined>;
  readonly argv: readonly string[];
  readonly reader: Reader;
  readonly writeFile: WriteFile;
  readonly nowMs: number;
  readonly print: (line: string) => void;
};

type Row = Readonly<Record<string, unknown>>;
type SqlValue = string | number | null;

const ENCRYPTION_KEY_BASE64 = /^[A-Za-z0-9+/]{43}=$/;
const DEFAULT_TIMEZONE = "Asia/Bangkok";
const V2_IV_BYTES = 12;
const LEGACY_PART_HEX_LENGTH = 32;

const ts = (column: string) => `floor(extract(epoch from ${column}) * 1000)::float8 AS ${column}`;

const SELECTS = {
  organizations: `SELECT id, name, line_channel_id, line_channel_secret, line_channel_token, timezone, ${ts("created_at")} FROM organizations ORDER BY id`,
  protocols: `SELECT id, organization_id, name, condition, description, expiry_days, ${ts("created_at")} FROM protocols ORDER BY id`,
  protocolDetails: `SELECT id, protocol_id, "order", message_type::text AS message_type, content, repeat_type::text AS repeat_type, send_time, day_of_week, day_of_month, repeat_until::text AS repeat_until, repeat_value FROM protocol_details ORDER BY id`,
  users: `SELECT id, organization_id, line_user_id, display_name, custom_name, picture_url, status::text AS status, ${ts("created_at")} FROM users ORDER BY id`,
  userProtocols: `SELECT id, user_id, protocol_id, ${ts("applied_at")}, ${ts("expires_at")}, status::text AS status FROM user_protocols ORDER BY id`,
  scheduledJobs: `SELECT id, user_protocol_id, detail_id, ${ts("scheduled_at")}, ${ts("sent_at")}, status::text AS status, retry_count, error_message FROM scheduled_jobs ORDER BY id`,
  staffUsers: `SELECT id, organization_id, email, name, role::text AS role, ${ts("created_at")} FROM staff_users ORDER BY id`,
} as const;

export function sqlLiteral(value: SqlValue): string {
  if (value === null) return "NULL";
  if (typeof value === "number") {
    if (!Number.isInteger(value)) throw new MigrationError("INVALID_SQL_NUMBER", "non-integer number");
    return String(value);
  }
  return `'${value.replaceAll("'", "''")}'`;
}

function insert(table: string, columns: readonly string[], values: readonly SqlValue[]): string {
  const quoted = columns.map((column) => `"${column}"`).join(", ");
  return `INSERT INTO "${table}" (${quoted}) VALUES (${values.map(sqlLiteral).join(", ")});`;
}

function toRow(table: string, raw: unknown): Row {
  if (typeof raw !== "object" || raw === null) throw new MigrationError("INVALID_ROW", `${table}: row is not an object`);
  return Object.fromEntries(Object.entries(raw));
}

function rowId(row: Row): string {
  return typeof row.id === "string" ? row.id : "unknown";
}

function invalid(table: string, row: Row, column: string): MigrationError {
  return new MigrationError("INVALID_COLUMN", `${table}.${column} id=${rowId(row)}`);
}

function text(table: string, row: Row, column: string): string {
  const value = row[column];
  if (typeof value !== "string") throw invalid(table, row, column);
  return value;
}

function nullableText(table: string, row: Row, column: string): string | null {
  const value = row[column];
  if (value === null || value === undefined) return null;
  return text(table, row, column);
}

function nullableInt(table: string, row: Row, column: string): number | null {
  const value = row[column];
  if (value === null || value === undefined) return null;
  const parsed = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof parsed !== "number" || !Number.isSafeInteger(parsed)) throw invalid(table, row, column);
  return parsed;
}

function int(table: string, row: Row, column: string): number {
  const value = nullableInt(table, row, column);
  if (value === null) throw invalid(table, row, column);
  return value;
}

function oneOf<T extends string>(table: string, row: Row, column: string, allowed: readonly T[]): T {
  const value = text(table, row, column);
  const match = allowed.find((candidate) => candidate === value);
  if (match === undefined) throw new MigrationError("UNKNOWN_ENUM_VALUE", `${table}.${column} value=${value} id=${rowId(row)}`);
  return match;
}

function parseEnv(env: RunInput["env"]) {
  const required = (name: string): string => {
    const value = env[name];
    if (value === undefined || value === "") throw new MigrationError("MISSING_ENV", name);
    return value;
  };
  const databaseUrl = required("DATABASE_URL");
  const encryptionKey = required("ENCRYPTION_KEY");
  const nextAuthSecret = required("NEXTAUTH_SECRET");
  if (!ENCRYPTION_KEY_BASE64.test(encryptionKey)) throw new MigrationError("INVALID_ENV", "ENCRYPTION_KEY");
  return { databaseUrl, encryptionKey: Uint8Array.from(atob(encryptionKey), (char) => char.charCodeAt(0)), nextAuthSecret };
}

function parseHex(part: string, expectedLength?: number): Uint8Array<ArrayBuffer> | null {
  if (part.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(part)) return null;
  if (expectedLength !== undefined && part.length !== expectedLength) return null;
  return Uint8Array.from(part.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
}

type Keys = { readonly legacy: CryptoKey; readonly v2: CryptoKey };

async function importKeys(nextAuthSecret: string, encryptionKey: Uint8Array<ArrayBuffer>): Promise<Keys> {
  const legacyBytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(nextAuthSecret));
  return {
    legacy: await crypto.subtle.importKey("raw", legacyBytes, "AES-GCM", false, ["decrypt"]),
    v2: await crypto.subtle.importKey("raw", encryptionKey, "AES-GCM", false, ["encrypt"]),
  };
}

async function decryptLegacy(key: CryptoKey, stored: string): Promise<string | null> {
  const parts = stored.split(":");
  if (parts.length !== 3) return null;
  const iv = parseHex(parts[0] ?? "", LEGACY_PART_HEX_LENGTH);
  const tag = parseHex(parts[1] ?? "", LEGACY_PART_HEX_LENGTH);
  const ciphertext = parseHex(parts[2] ?? "");
  if (iv === null || tag === null || ciphertext === null) return null;
  try {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, Uint8Array.from([...ciphertext, ...tag]));
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(plain);
  } catch {
    return null;
  }
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function reencryptLine(keys: Keys, row: Row, column: "line_channel_secret" | "line_channel_token"): Promise<string> {
  const orgId = rowId(row);
  const plain = await decryptLegacy(keys.legacy, text("organizations", row, column));
  if (plain === null) throw new MigrationError("LINE_CREDENTIAL_UNREADABLE", `column=${column} org=${orgId}`);
  const iv = crypto.getRandomValues(new Uint8Array(V2_IV_BYTES));
  const aad = new TextEncoder().encode(`25pmm:${column}:${orgId}:v1`);
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, keys.v2, new TextEncoder().encode(plain));
  return base64Url(Uint8Array.from([...iv, ...new Uint8Array(sealed)]));
}

function timezoneOf(row: Row): (typeof timezones)[number] {
  const value = nullableText("organizations", row, "timezone");
  if (value === null || value === "") return DEFAULT_TIMEZONE;
  const match = timezones.find((candidate) => candidate === value);
  if (match === undefined) throw new MigrationError("UNSUPPORTED_TIMEZONE", `value=${value} org=${rowId(row)}`);
  return match;
}

async function organizationInserts(rows: readonly Row[], keys: Keys): Promise<string[]> {
  const columns = ["id", "name", "line_channel_id", "line_channel_secret", "line_channel_token", "key_version", "timezone", "line_basic_id", "line_bot_user_id", "line_token_rejected", "created_at"];
  const statements: string[] = [];
  for (const row of rows) {
    const secret = await reencryptLine(keys, row, "line_channel_secret");
    const token = await reencryptLine(keys, row, "line_channel_token");
    const t = "organizations";
    statements.push(insert(t, columns, [text(t, row, "id"), text(t, row, "name"), text(t, row, "line_channel_id"), secret, token, 1, timezoneOf(row), null, null, 0, int(t, row, "created_at")]));
  }
  return statements;
}

async function staffInserts(rows: readonly Row[], nowMs: number): Promise<{ statements: string[]; invites: string[] }> {
  const t = "staff_users";
  const columns = ["id", "organization_id", "email", "password_hash", "name", "role", "status", "invite_token_hash", "invite_expiry", "last_sign_in", "created_at"];
  const seen = new Set<string>();
  const statements: string[] = [];
  const invites: string[] = [];
  for (const row of rows) {
    const email = text(t, row, "email");
    const folded = email.toLowerCase();
    if (seen.has(folded)) throw new MigrationError("DUPLICATE_STAFF_EMAIL", `email=${folded}`);
    seen.add(folded);
    const name = nullableText(t, row, "name");
    if (name === null || name.trim() === "") throw new MigrationError("EMPTY_STAFF_NAME", `staff=${rowId(row)}`);
    // Legacy bcrypt hashes are unusable in v2, so every migrated person must set a password through an invite.
    const invite = await issueInvite();
    statements.push(insert(t, columns, [text(t, row, "id"), text(t, row, "organization_id"), email, null, name, oneOf(t, row, "role", staffRoles), "INVITED", invite.tokenHash, nowMs + INVITE_TTL_MS, null, int(t, row, "created_at")]));
    invites.push(`${rowId(row)} ${invite.setPasswordPath}`);
  }
  return { statements, invites };
}

function userInserts(rows: readonly Row[]): string[] {
  const t = "users";
  const columns = ["id", "organization_id", "line_user_id", "display_name", "picture_url", "custom_name", "status", "created_at"];
  return rows.map((row) =>
    insert(t, columns, [text(t, row, "id"), text(t, row, "organization_id"), text(t, row, "line_user_id"), text(t, row, "display_name"), nullableText(t, row, "picture_url"), nullableText(t, row, "custom_name"), oneOf(t, row, "status", patientStatuses), int(t, row, "created_at")]),
  );
}

function protocolInserts(rows: readonly Row[]): string[] {
  const t = "protocols";
  const columns = ["id", "organization_id", "name", "condition", "description", "expiry_days", "archived_at", "created_at"];
  return rows.map((row) =>
    insert(t, columns, [text(t, row, "id"), text(t, row, "organization_id"), text(t, row, "name"), text(t, row, "condition"), nullableText(t, row, "description"), int(t, row, "expiry_days"), null, int(t, row, "created_at")]),
  );
}

const VIDEO_EXTENSION = /\.(mp4|mov)$/i;
const FLEX_ALT_TEXT = "Notification";

type Derived = { readonly previewUrl: string | null; readonly altText: string | null };

// LINE requires both fields and v2 never invents them at send time, so export fills them as the legacy send did.
function derive(detail: Row): Derived {
  const type = oneOf("protocol_details", detail, "message_type", messageTypes);
  if (type === "VIDEO") return { previewUrl: text("protocol_details", detail, "content").replace(VIDEO_EXTENSION, ".jpg"), altText: null };
  return { previewUrl: null, altText: type === "FLEX" ? FLEX_ALT_TEXT : null };
}

function assertVideoPreviewsDerivable(rows: readonly Row[]): void {
  const bad = rows.filter((row) => oneOf("protocol_details", row, "message_type", messageTypes) === "VIDEO" && !VIDEO_EXTENSION.test(text("protocol_details", row, "content"))).map(rowId);
  if (bad.length > 0) throw new MigrationError("VIDEO_PREVIEW_UNDERIVABLE", `details ${bad.join(", ")}: fix the content URL in the legacy data to end in .mp4 or .mov, then rerun`);
}

function detailInserts(rows: readonly Row[]): string[] {
  const t = "protocol_details";
  const columns = ["id", "protocol_id", "order", "message_type", "content", "repeat_type", "send_time", "day_of_week", "day_of_month", "repeat_until", "repeat_value", "preview_url", "alt_text", "removed_at"];
  return rows.map((row) => {
    const { previewUrl, altText } = derive(row);
    return insert(t, columns, [text(t, row, "id"), text(t, row, "protocol_id"), int(t, row, "order"), oneOf(t, row, "message_type", messageTypes), text(t, row, "content"), oneOf(t, row, "repeat_type", repeatTypes), text(t, row, "send_time"), nullableInt(t, row, "day_of_week"), nullableInt(t, row, "day_of_month"), oneOf(t, row, "repeat_until", repeatUntils), nullableText(t, row, "repeat_value"), previewUrl, altText, null]);
  });
}

function userProtocolInserts(rows: readonly Row[]): string[] {
  const t = "user_protocols";
  const columns = ["id", "user_id", "protocol_id", "applied_at", "expires_at", "status"];
  return rows.map((row) =>
    insert(t, columns, [text(t, row, "id"), text(t, row, "user_id"), text(t, row, "protocol_id"), int(t, row, "applied_at"), int(t, row, "expires_at"), oneOf(t, row, "status", appliedProtocolStatuses)]),
  );
}

function jobInserts(rows: readonly Row[], detailRows: readonly Row[]): string[] {
  const t = "scheduled_jobs";
  const columns = ["id", "user_protocol_id", "detail_id", "message_type", "content", "preview_url", "alt_text", "status", "scheduled_at", "queued_at", "sent_at", "attempt_count", "last_error"];
  const details = new Map(detailRows.map((detail) => [rowId(detail), detail]));
  return rows.map((row) => {
    const detailId = text(t, row, "detail_id");
    const detail = details.get(detailId);
    if (detail === undefined) throw new MigrationError("MISSING_DETAIL", `job=${rowId(row)} detail=${detailId}`);
    const { previewUrl, altText } = derive(detail);
    const values = [text(t, row, "id"), text(t, row, "user_protocol_id"), detailId, oneOf("protocol_details", detail, "message_type", messageTypes), text("protocol_details", detail, "content"), previewUrl, altText, oneOf(t, row, "status", jobStatuses), int(t, row, "scheduled_at"), null, nullableInt(t, row, "sent_at"), int(t, row, "retry_count"), nullableText(t, row, "error_message")];
    return insert(t, columns, values);
  });
}

async function select(reader: Reader, table: string, statement: string): Promise<Row[]> {
  return (await reader(statement)).map((raw) => toRow(table, raw));
}

export async function run({ env, argv, reader, writeFile: write, nowMs, print }: RunInput): Promise<void> {
  const config = parseEnv(env);
  const outputPath = argv[0];
  if (outputPath === undefined || outputPath === "") throw new MigrationError("MISSING_ARGUMENT", "output file path");
  const keys = await importKeys(config.nextAuthSecret, config.encryptionKey);

  const organizations = await select(reader, "organizations", SELECTS.organizations);
  const protocols = await select(reader, "protocols", SELECTS.protocols);
  const details = await select(reader, "protocol_details", SELECTS.protocolDetails);
  const users = await select(reader, "users", SELECTS.users);
  const userProtocols = await select(reader, "user_protocols", SELECTS.userProtocols);
  const jobs = await select(reader, "scheduled_jobs", SELECTS.scheduledJobs);
  const staff = await select(reader, "staff_users", SELECTS.staffUsers);

  assertVideoPreviewsDerivable(details);
  const organizationStatements = await organizationInserts(organizations, keys);
  const staffUsers = await staffInserts(staff, nowMs);
  const statements = [
    ...organizationStatements,
    ...staffUsers.statements,
    ...userInserts(users),
    ...protocolInserts(protocols),
    ...detailInserts(details),
    ...userProtocolInserts(userProtocols),
    ...jobInserts(jobs, details),
  ];
  await write(outputPath, `${statements.join("\n")}\n`);
  for (const line of staffUsers.invites) print(line);
}

if (import.meta.main) {
  const url = process.env.DATABASE_URL ?? "";
  let sql: SQL | undefined;
  try {
    await run({
      env: process.env,
      argv: process.argv.slice(2),
      reader: (statement) => (sql ??= new SQL(url)).unsafe(statement),
      nowMs: Date.now(),
      print: (line) => console.log(line),
      writeFile: (path, content) => writeFile(path, content, { flag: "wx", mode: 0o600 }),
    });
  } catch (error) {
    if (error instanceof MigrationError) {
      console.error(error.message);
      process.exitCode = 1;
    } else {
      console.error(error instanceof Error ? error.name : "unknown error");
      process.exitCode = 2;
    }
  } finally {
    await sql?.close();
  }
}

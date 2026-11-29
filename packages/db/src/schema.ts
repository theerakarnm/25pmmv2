import { check, index, integer, sqliteTable, text, unique, uniqueIndex } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

export const timezones = ["Asia/Bangkok", "Asia/Singapore", "Asia/Tokyo"] as const;
export const staffRoles = ["ADMIN", "STAFF"] as const;
export const staffStatuses = ["ACTIVE", "INVITED"] as const;
export const patientStatuses = ["ACTIVE", "BLOCKED"] as const;
export const messageTypes = ["TEXT", "IMAGE", "VIDEO", "FLEX"] as const;
export const repeatTypes = ["ONCE", "DAILY", "WEEKLY", "MONTHLY"] as const;
export const repeatUntils = ["PROTOCOL_EXPIRY", "N_TIMES", "CUSTOM_DATE"] as const;
export const appliedProtocolStatuses = ["ACTIVE", "COMPLETED", "CANCELLED"] as const;
export const jobStatuses = ["PENDING", "QUEUED", "SENT", "FAILED", "SKIPPED"] as const;

const ALT_TEXT_MAX_LENGTH = 400;

// Literals are inlined because drizzle would bind them as params, which a CHECK cannot use.
function oneOf(name: string, column: string, values: readonly string[]) {
  const literals = values.map((value) => `'${value}'`).join(", ");
  return check(name, sql.raw(`"${column}" IN (${literals})`));
}

function altTextLimit(name: string) {
  return check(name, sql.raw(`"alt_text" IS NULL OR length("alt_text") <= ${ALT_TEXT_MAX_LENGTH}`));
}

export const organizations = sqliteTable(
  "organizations",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    lineChannelId: text("line_channel_id").notNull().unique(),
    lineChannelSecret: text("line_channel_secret").notNull(),
    lineChannelToken: text("line_channel_token").notNull(),
    keyVersion: integer("key_version").notNull(),
    timezone: text("timezone", { enum: timezones }).notNull().default("Asia/Bangkok"),
    lineBasicId: text("line_basic_id"),
    lineBotUserId: text("line_bot_user_id"),
    lineTokenRejected: integer("line_token_rejected").notNull().default(0),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [oneOf("organizations_timezone_check", "timezone", timezones), uniqueIndex("organizations_line_bot_user_id_unique").on(table.lineBotUserId)],
);

export const staffUsers = sqliteTable(
  "staff_users",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id),
    email: text("email").notNull().unique(),
    passwordHash: text("password_hash"),
    name: text("name").notNull(),
    role: text("role", { enum: staffRoles }).notNull(),
    status: text("status", { enum: staffStatuses }).notNull(),
    inviteTokenHash: text("invite_token_hash").unique(),
    inviteExpiry: integer("invite_expiry"),
    lastSignIn: integer("last_sign_in"),
    createdAt: integer("created_at").notNull(),
  },
  () => [
    oneOf("staff_users_role_check", "role", staffRoles),
    oneOf("staff_users_status_check", "status", staffStatuses),
    check("staff_users_active_has_password_check", sql.raw(`"status" = 'INVITED' OR "password_hash" IS NOT NULL`)),
  ],
);

export const sessions = sqliteTable("sessions", {
  id: text("id").primaryKey(),
  staffUserId: text("staff_user_id")
    .notNull()
    .references(() => staffUsers.id),
  sessionIdHash: text("session_id_hash").notNull().unique(),
  expiresAt: integer("expires_at").notNull(),
});

export const users = sqliteTable(
  "users",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id),
    lineUserId: text("line_user_id").notNull(),
    displayName: text("display_name").notNull(),
    pictureUrl: text("picture_url"),
    customName: text("custom_name"),
    status: text("status", { enum: patientStatuses }).notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    unique().on(table.organizationId, table.lineUserId),
    oneOf("users_status_check", "status", patientStatuses),
  ],
);

export const protocols = sqliteTable("protocols", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organizations.id),
  name: text("name").notNull(),
  condition: text("condition").notNull(),
  description: text("description"),
  expiryDays: integer("expiry_days").notNull(),
  archivedAt: integer("archived_at"),
  createdAt: integer("created_at").notNull(),
});

export const protocolDetails = sqliteTable(
  "protocol_details",
  {
    id: text("id").primaryKey(),
    protocolId: text("protocol_id")
      .notNull()
      .references(() => protocols.id),
    order: integer("order").notNull(),
    messageType: text("message_type", { enum: messageTypes }).notNull(),
    content: text("content").notNull(),
    repeatType: text("repeat_type", { enum: repeatTypes }).notNull(),
    sendTime: text("send_time").notNull(),
    dayOfWeek: integer("day_of_week"),
    dayOfMonth: integer("day_of_month"),
    repeatUntil: text("repeat_until", { enum: repeatUntils }).notNull(),
    repeatValue: text("repeat_value"),
    previewUrl: text("preview_url"),
    altText: text("alt_text"),
    // Jobs reference detail rows, so an edit retires rows instead of deleting them.
    removedAt: integer("removed_at"),
  },
  () => [
    oneOf("protocol_details_message_type_check", "message_type", messageTypes),
    oneOf("protocol_details_repeat_type_check", "repeat_type", repeatTypes),
    oneOf("protocol_details_repeat_until_check", "repeat_until", repeatUntils),
    altTextLimit("protocol_details_alt_text_check"),
  ],
);

export const userProtocols = sqliteTable(
  "user_protocols",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    protocolId: text("protocol_id")
      .notNull()
      .references(() => protocols.id),
    appliedAt: integer("applied_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    status: text("status", { enum: appliedProtocolStatuses }).notNull(),
  },
  () => [oneOf("user_protocols_status_check", "status", appliedProtocolStatuses)],
);

export const scheduledJobs = sqliteTable(
  "scheduled_jobs",
  {
    id: text("id").primaryKey(),
    userProtocolId: text("user_protocol_id")
      .notNull()
      .references(() => userProtocols.id),
    detailId: text("detail_id")
      .notNull()
      .references(() => protocolDetails.id),
    messageType: text("message_type", { enum: messageTypes }).notNull(),
    content: text("content").notNull(),
    previewUrl: text("preview_url"),
    altText: text("alt_text"),
    status: text("status", { enum: jobStatuses }).notNull(),
    scheduledAt: integer("scheduled_at").notNull(),
    queuedAt: integer("queued_at"),
    sentAt: integer("sent_at"),
    attemptCount: integer("attempt_count").notNull().default(0),
    lastError: text("last_error"),
  },
  (table) => [
    index("scheduled_jobs_status_scheduled_at_idx").on(table.status, table.scheduledAt),
    index("scheduled_jobs_user_protocol_id_status_idx").on(table.userProtocolId, table.status),
    oneOf("scheduled_jobs_message_type_check", "message_type", messageTypes),
    oneOf("scheduled_jobs_status_check", "status", jobStatuses),
    altTextLimit("scheduled_jobs_alt_text_check"),
  ],
);

export const webhookEvents = sqliteTable(
  "webhook_events",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id),
    lineEventId: text("line_event_id").notNull(),
    eventType: text("event_type").notNull(),
    receivedAt: integer("received_at").notNull(),
    lineUserId: text("line_user_id"),
    occurredAt: integer("occurred_at"),
    processedAt: integer("processed_at"),
  },
  (table) => [
    unique().on(table.organizationId, table.lineEventId),
    index("webhook_events_org_line_user_occurred_at_idx").on(table.organizationId, table.lineUserId, table.occurredAt),
  ],
);

export const auditLogs = sqliteTable("audit_logs", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organizations.id),
  actor: text("actor").notNull(),
  action: text("action").notNull(),
  entity: text("entity").notNull(),
  beforeJson: text("before_json"),
  afterJson: text("after_json"),
  at: integer("at").notNull(),
});

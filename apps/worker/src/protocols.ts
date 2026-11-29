import { HttpApiBuilder } from "@effect/platform";
import { and, desc, eq, exists, isNull, or, sql } from "drizzle-orm";
import { Effect, Option } from "effect";
import { InvalidScheduleError, parseScheduleDetail, type ScheduleRule, type StoredScheduleDetail } from "@25pmm/core/schedule";
import { protocolDetails, protocols } from "@25pmm/db/schema";
import { Api, CurrentStaff, MEDIA_URL_MAX_LENGTH, type ProtocolMessageInput, type ScheduleInput } from "./api.ts";
import { query } from "./auth.ts";
import { InvalidProtocol, ProtocolNotFound, StorageUnavailable, type invalidProtocolReasons } from "./errors.ts";
import { Bucket, Clock, Crypto, Db } from "./services.ts";
import { isHttpsUrl, isUploadKey, type Extension } from "./media.ts";
import { PREVIEW_MAX_BYTES } from "./uploads.ts";

type Reason = (typeof invalidProtocolReasons)[number];

const TEXT_MAX_LENGTH = 5000;
const FLEX_MAX_LENGTH = 50_000;
const HEAD_CONCURRENCY = 8;

// D1 allows 100 bound values per statement. A row binds 13, and the EXISTS guard binds 2 more.
const D1_MAX_PARAMS = 100;
const COLUMNS_PER_ROW = 13;
const GUARD_PARAMS = 2;
const ROWS_PER_INSERT = Math.floor((D1_MAX_PARAMS - GUARD_PARAMS) / COLUMNS_PER_ROW);

type StoredMessage = StoredScheduleDetail & {
  readonly order: number;
  readonly messageType: ProtocolMessageInput["messageType"];
  readonly content: string;
  readonly previewUrl: string | null;
  readonly altText: string | null;
};

const invalid = (reason: Reason) => new InvalidProtocol({ reason });

/** ONCE has no end rule, and a day field only means something to the repeat type that reads it. */
export function storedSchedule(message: ScheduleInput): Effect.Effect<StoredScheduleDetail, InvalidProtocol> {
  const { repeatType, sendTime } = message;
  if (repeatType === "ONCE") {
    return Effect.succeed({ repeatType, sendTime, dayOfWeek: null, dayOfMonth: null, repeatUntil: "PROTOCOL_EXPIRY", repeatValue: message.repeatValue ?? null });
  }
  if (message.repeatUntil === undefined) return Effect.fail(invalid("repeat_until_required"));
  return Effect.succeed({
    repeatType,
    sendTime,
    dayOfWeek: repeatType === "WEEKLY" ? (message.dayOfWeek ?? null) : null,
    dayOfMonth: repeatType === "MONTHLY" ? (message.dayOfMonth ?? null) : null,
    repeatUntil: message.repeatUntil,
    repeatValue: message.repeatUntil === "PROTOCOL_EXPIRY" ? null : (message.repeatValue ?? null),
  });
}

export const checkSchedule = (schedule: StoredScheduleDetail): Effect.Effect<ScheduleRule, InvalidProtocol> =>
  Effect.suspend(() => {
    try {
      return Effect.succeed(parseScheduleDetail(schedule));
    } catch (error) {
      if (error instanceof InvalidScheduleError) return Effect.fail(invalid("schedule_invalid"));
      throw error;
    }
  });

/** A legacy https URL is kept only where this protocol already stores it in the same role. */
const keepsLegacyUrl = (value: string, live: ReadonlySet<string>) => value.length <= MEDIA_URL_MAX_LENGTH && isHttpsUrl(value) && live.has(value);

const isMedia = (value: string, organizationId: string, allowed: readonly Extension[], live: ReadonlySet<string>) =>
  isUploadKey(value, organizationId, allowed) || keepsLegacyUrl(value, live);

function checkMedia(message: ProtocolMessageInput, organizationId: string, live: LiveKeys): Reason | undefined {
  const { messageType, content, previewUrl, altText } = message;
  if (previewUrl !== undefined && messageType !== "VIDEO") return "preview_not_allowed";
  if (messageType === "VIDEO" && previewUrl === undefined) return "preview_required";
  if (altText !== undefined && messageType !== "FLEX") return "alt_text_not_allowed";
  if (messageType === "FLEX" && (altText === undefined || altText === "")) return "alt_text_required";
  switch (messageType) {
    case "TEXT":
      return content.length >= 1 && content.length <= TEXT_MAX_LENGTH ? undefined : "content_invalid";
    case "FLEX":
      return content.length >= 1 && content.length <= FLEX_MAX_LENGTH ? undefined : "content_invalid";
    case "IMAGE":
      return isMedia(content, organizationId, ["jpg", "png"], live.content) ? undefined : "upload_key_invalid";
    case "VIDEO":
      if (!isMedia(content, organizationId, ["mp4"], live.content)) return "upload_key_invalid";
      return previewUrl !== undefined && isMedia(previewUrl, organizationId, ["jpg", "png"], live.previews) ? undefined : "upload_key_invalid";
    default: {
      const unchecked: never = messageType;
      return unchecked;
    }
  }
}

function storedMessage(message: ProtocolMessageInput, organizationId: string, live: LiveKeys): Effect.Effect<StoredMessage, InvalidProtocol> {
  return Effect.gen(function* () {
    const schedule = yield* storedSchedule(message);
    yield* checkSchedule(schedule);
    const reason = checkMedia(message, organizationId, live);
    if (reason !== undefined) return yield* invalid(reason);
    return { ...schedule, order: message.order, messageType: message.messageType, content: message.content, previewUrl: message.previewUrl ?? null, altText: message.altText ?? null };
  });
}

type UploadRef = { readonly key: string; readonly maxBytes: number | undefined };

/** One head per key, and the preview limit wins when a key is used both ways. */
function uploadRefs(messages: readonly StoredMessage[]): UploadRef[] {
  const limits = new Map<string, number | undefined>();
  for (const { key, maxBytes } of messageRefs(messages)) {
    limits.set(key, limits.get(key) ?? maxBytes);
  }
  return [...limits].map(([key, maxBytes]) => ({ key, maxBytes }));
}

function messageRefs(messages: readonly StoredMessage[]): UploadRef[] {
  return messages.flatMap((message): UploadRef[] => {
    if (message.messageType === "IMAGE") return [{ key: message.content, maxBytes: undefined }];
    if (message.messageType === "VIDEO" && message.previewUrl !== null) {
      return [
        { key: message.content, maxBytes: undefined },
        { key: message.previewUrl, maxBytes: PREVIEW_MAX_BYTES },
      ];
    }
    return [];
  });
}

type LiveKeys = { readonly content: ReadonlySet<string>; readonly previews: ReadonlySet<string> };

const NO_LIVE_KEYS: LiveKeys = { content: new Set(), previews: new Set() };

/** Keys already checked at an earlier save. A preview key was size checked, a content key was not, so only a live preview may skip the size rule. */
const alreadyChecked = (live: LiveKeys) => (ref: UploadRef) => live.previews.has(ref.key) || (ref.maxBytes === undefined && live.content.has(ref.key));

const checkUploadExists = ({ key, maxBytes }: UploadRef) =>
  Effect.gen(function* () {
    const bucket = yield* Bucket;
    const size = yield* bucket.head(key).pipe(
      Effect.catchAll(() =>
        Effect.logError("bucket head failed").pipe(Effect.annotateLogs({ operation: "checkUpload" }), Effect.zipRight(Effect.fail(new StorageUnavailable()))),
      ),
    );
    if (Option.isNone(size)) return yield* invalid("upload_missing");
    if (maxBytes !== undefined && size.value > maxBytes) return yield* invalid("preview_too_large");
  });

function validatedMessages(organizationId: string, inputs: readonly ProtocolMessageInput[], live: LiveKeys = NO_LIVE_KEYS) {
  return Effect.gen(function* () {
    const messages = yield* Effect.forEach(inputs, (input) => storedMessage(input, organizationId, live));
    if (new Set(messages.map((message) => message.order)).size !== messages.length) return yield* invalid("order_duplicate");
    yield* Effect.forEach(uploadRefs(messages).filter((ref) => !isHttpsUrl(ref.key) && !alreadyChecked(live)(ref)), checkUploadExists, { concurrency: HEAD_CONCURRENCY, discard: true });
    return messages;
  });
}

type Database = Effect.Effect.Success<typeof Db>;

export const liveProtocol = (id: string, organizationId: string) => and(eq(protocols.id, id), eq(protocols.organizationId, organizationId), isNull(protocols.archivedAt));

/** Every insert is guarded by the live-protocol predicate, so an archive that lands mid-save leaves nothing behind. */
function insertMessages(db: Database, protocolId: string, organizationId: string, messages: readonly StoredMessage[], newId: () => string) {
  const statements = [];
  for (let start = 0; start < messages.length; start += ROWS_PER_INSERT) {
    const rows = messages.slice(start, start + ROWS_PER_INSERT).map(
      (m) =>
        sql`(${newId()}, ${protocolId}, ${m.order}, ${m.messageType}, ${m.content}, ${m.repeatType}, ${m.sendTime}, ${m.dayOfWeek}, ${m.dayOfMonth}, ${m.repeatUntil}, ${m.repeatValue}, ${m.previewUrl}, ${m.altText}, NULL)`,
    );
    // Insert-select takes every column in schema order, so the VALUES row ends with the NULL removed_at.
    statements.push(
      db.insert(protocolDetails).select(sql`SELECT * FROM (VALUES ${sql.join(rows, sql`, `)})
        WHERE EXISTS (SELECT 1 FROM protocols WHERE id = ${protocolId} AND organization_id = ${organizationId} AND archived_at IS NULL)`),
    );
  }
  return statements;
}

export const inLiveProtocol = (db: Database, protocolId: string, organizationId: string) =>
  exists(db.select({ one: sql`1` }).from(protocols).where(liveProtocol(protocolId, organizationId)));

function liveKeys(db: Database, protocolId: string, organizationId: string) {
  return db
    .select({ messageType: protocolDetails.messageType, content: protocolDetails.content, previewUrl: protocolDetails.previewUrl })
    .from(protocolDetails)
    .where(
      and(
        eq(protocolDetails.protocolId, protocolId),
        isNull(protocolDetails.removedAt),
        or(eq(protocolDetails.messageType, "IMAGE"), eq(protocolDetails.messageType, "VIDEO")),
        inLiveProtocol(db, protocolId, organizationId),
      ),
    );
}

const messageColumns = {
  id: protocolDetails.id,
  order: protocolDetails.order,
  messageType: protocolDetails.messageType,
  content: protocolDetails.content,
  repeatType: protocolDetails.repeatType,
  sendTime: protocolDetails.sendTime,
  dayOfWeek: protocolDetails.dayOfWeek,
  dayOfMonth: protocolDetails.dayOfMonth,
  repeatUntil: protocolDetails.repeatUntil,
  repeatValue: protocolDetails.repeatValue,
  previewUrl: protocolDetails.previewUrl,
  altText: protocolDetails.altText,
};

// instr on lower() rather than LIKE, so "%" and "_" in a search are plain characters.
const matchesSearch = (search: string) =>
  or(sql`instr(lower(${protocols.name}), lower(${search})) > 0`, sql`instr(lower(${protocols.condition}), lower(${search})) > 0`);

// Drizzle drops table qualifiers inside a single-table select, so the correlated subqueries name their tables themselves.
const liveMessageCount = sql<number>`(SELECT count(*) FROM protocol_details d WHERE d.protocol_id = "protocols"."id" AND d.removed_at IS NULL)`;
const activePatientCount = sql<number>`(SELECT count(DISTINCT up.user_id) FROM user_protocols up WHERE up.protocol_id = "protocols"."id" AND up.status = 'ACTIVE')`;

export const ProtocolsGroupLive = HttpApiBuilder.group(Api, "protocols", (handlers) =>
  handlers
    .handle("list", ({ urlParams }) =>
      Effect.gen(function* () {
        const { organizationId } = yield* CurrentStaff;
        return yield* query("listProtocols", (db) =>
          db
            .select({
              id: protocols.id,
              name: protocols.name,
              condition: protocols.condition,
              expiryDays: protocols.expiryDays,
              messageCount: liveMessageCount,
              patientCount: activePatientCount,
              createdAt: protocols.createdAt,
            })
            .from(protocols)
            .where(
              and(
                eq(protocols.organizationId, organizationId),
                isNull(protocols.archivedAt),
                urlParams.search ? matchesSearch(urlParams.search) : undefined,
                urlParams.condition ? eq(protocols.condition, urlParams.condition) : undefined,
              ),
            )
            .orderBy(desc(protocols.createdAt), desc(protocols.id)),
        );
      }),
    )
    .handle("get", ({ path }) =>
      Effect.gen(function* () {
        const { organizationId } = yield* CurrentStaff;
        // One batch, so the protocol and its messages come from the same snapshot.
        const [found, messages] = yield* query("getProtocol", (db) =>
          db.batch([
            db
              .select({ id: protocols.id, name: protocols.name, condition: protocols.condition, description: protocols.description, expiryDays: protocols.expiryDays, createdAt: protocols.createdAt })
              .from(protocols)
              .where(liveProtocol(path.id, organizationId)),
            db
              .select(messageColumns)
              .from(protocolDetails)
              .where(and(eq(protocolDetails.protocolId, path.id), isNull(protocolDetails.removedAt), inLiveProtocol(db, path.id, organizationId)))
              .orderBy(protocolDetails.order, protocolDetails.id),
          ]),
        );
        if (found[0] === undefined) return yield* new ProtocolNotFound();
        return { ...found[0], messages };
      }),
    )
    .handle("create", ({ payload }) =>
      Effect.gen(function* () {
        const { organizationId } = yield* CurrentStaff;
        const messages = yield* validatedMessages(organizationId, payload.messages);
        const crypto = yield* Crypto;
        const id = crypto.uuid();
        const createdAt = yield* (yield* Clock).nowMs;
        yield* query("createProtocol", (db) =>
          db.batch([
            db.insert(protocols).values({
              id,
              organizationId,
              name: payload.name,
              condition: payload.condition,
              description: payload.description ?? null,
              expiryDays: payload.expiryDays,
              createdAt,
            }),
            ...insertMessages(db, id, organizationId, messages, crypto.uuid),
          ]),
        );
        return { id };
      }),
    )
    .handle("update", ({ path, payload }) =>
      Effect.gen(function* () {
        const { organizationId } = yield* CurrentStaff;
        // Early 404 so a foreign or archived protocol never costs bucket calls; the batch re-checks because an archive can land in between.
        const existing = yield* query("findProtocol", (db) => db.select({ id: protocols.id }).from(protocols).where(liveProtocol(path.id, organizationId)));
        if (existing[0] === undefined) return yield* new ProtocolNotFound();
        const liveRows = yield* query("liveProtocolKeys", (db) => liveKeys(db, path.id, organizationId));
        const live: LiveKeys = {
          content: new Set(liveRows.map((row) => row.content)),
          previews: new Set(liveRows.flatMap((row) => (row.previewUrl === null ? [] : [row.previewUrl]))),
        };
        const messages = yield* validatedMessages(organizationId, payload.messages, live);
        const crypto = yield* Crypto;
        const removedAt = yield* (yield* Clock).nowMs;
        const [updated] = yield* query("updateProtocol", (db) =>
          db.batch([
            db
              .update(protocols)
              .set({ name: payload.name, condition: payload.condition, description: payload.description ?? null, expiryDays: payload.expiryDays })
              .where(liveProtocol(path.id, organizationId))
              .returning({ id: protocols.id }),
            db
              .update(protocolDetails)
              .set({ removedAt })
              .where(
                and(
                  eq(protocolDetails.protocolId, path.id),
                  isNull(protocolDetails.removedAt),
                  inLiveProtocol(db, path.id, organizationId),
                ),
              ),
            ...insertMessages(db, path.id, organizationId, messages, crypto.uuid),
          ]),
        );
        if (updated.length === 0) return yield* new ProtocolNotFound();
      }),
    )
    .handle("archive", ({ path }) =>
      Effect.gen(function* () {
        const { organizationId } = yield* CurrentStaff;
        const now = yield* (yield* Clock).nowMs;
        const archived = yield* query("archiveProtocol", (db) =>
          db
            .update(protocols)
            .set({ archivedAt: sql`coalesce(${protocols.archivedAt}, ${now})` })
            .where(and(eq(protocols.id, path.id), eq(protocols.organizationId, organizationId)))
            .returning({ id: protocols.id }),
        );
        if (archived[0] === undefined) return yield* new ProtocolNotFound();
      }),
    ),
);

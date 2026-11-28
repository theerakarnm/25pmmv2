import { and, eq, exists, gt, gte, inArray, not, sql } from "drizzle-orm";
import { Effect, Option, Redacted, Schema } from "effect";
import { organizations, scheduledJobs, userProtocols, users, webhookEvents } from "@25pmm/db/schema";
import { EventMessage } from "./api.ts";
import { query } from "./auth.ts";
import { decryptChannel } from "./settings.ts";
import { Clock, Crypto, LineClient, type Db, type LineProfile } from "./services.ts";

type StoredEvent = {
  readonly id: string;
  readonly organizationId: string;
  readonly lineUserId: string;
  readonly occurredAt: number;
};

type Database = Effect.Effect.Success<typeof Db>;

/**
 * Queues are unordered and consumers run concurrently, so "superseded" is decided inside the write itself.
 * A tie goes to the unfollow, which keeps the patient blocked when LINE gives both the same millisecond.
 */
const supersededByUnfollow = (db: Database, event: StoredEvent) =>
  exists(
    db
      .select({ one: sql`1` })
      .from(webhookEvents)
      .where(
        and(
          eq(webhookEvents.organizationId, event.organizationId),
          eq(webhookEvents.lineUserId, event.lineUserId),
          eq(webhookEvents.eventType, "unfollow"),
          gte(webhookEvents.occurredAt, event.occurredAt),
        ),
      ),
  );

const supersededByFollow = (db: Database, event: StoredEvent) =>
  exists(
    db
      .select({ one: sql`1` })
      .from(webhookEvents)
      .where(
        and(
          eq(webhookEvents.organizationId, event.organizationId),
          eq(webhookEvents.lineUserId, event.lineUserId),
          eq(webhookEvents.eventType, "follow"),
          gt(webhookEvents.occurredAt, event.occurredAt),
        ),
      ),
  );

const markProcessed = (db: Database, event: StoredEvent, now: number) =>
  db
    .update(webhookEvents)
    .set({ processedAt: now })
    .where(and(eq(webhookEvents.organizationId, event.organizationId), eq(webhookEvents.id, event.id)));

function findEvent(message: EventMessage) {
  return query("findEvent", (db) =>
    db
      .select({
        id: webhookEvents.id,
        eventType: webhookEvents.eventType,
        lineUserId: webhookEvents.lineUserId,
        occurredAt: webhookEvents.occurredAt,
        processedAt: webhookEvents.processedAt,
      })
      .from(webhookEvents)
      .where(and(eq(webhookEvents.organizationId, message.organizationId), eq(webhookEvents.lineEventId, message.lineEventId)))
      .limit(1),
  );
}

function fetchProfile(event: StoredEvent) {
  return Effect.gen(function* () {
    const rows = yield* query("findClinicToken", (db) =>
      db
        .select({ token: organizations.lineChannelToken, keyVersion: organizations.keyVersion })
        .from(organizations)
        .where(eq(organizations.id, event.organizationId))
        .limit(1),
    );
    const clinic = rows[0];
    if (clinic === undefined) return yield* Effect.die(new Error("organization row is missing"));
    const token = yield* decryptChannel("line_channel_token", event.organizationId, clinic.keyVersion, clinic.token);
    const profile = yield* (yield* LineClient).getProfile(Redacted.make(token), event.lineUserId);
    if (Option.isNone(profile)) {
      yield* Effect.logWarning("LINE refused the profile lookup").pipe(Effect.annotateLogs({ organizationId: event.organizationId }));
    }
    return profile;
  });
}

function applyFollow(event: StoredEvent, profile: Option.Option<LineProfile>) {
  return Effect.gen(function* () {
    const id = (yield* Crypto).uuid();
    const now = yield* (yield* Clock).nowMs;
    // Without a profile the existing name and picture stay, and a new row gets an empty name because the column is NOT NULL.
    const profileFields = Option.match(profile, {
      onNone: () => ({}),
      onSome: (found) => ({ displayName: found.displayName, pictureUrl: found.pictureUrl }),
    });
    yield* query("applyFollow", (db) => {
      const superseded = supersededByUnfollow(db, event);
      return db.batch([
        db
          .insert(users)
          .values({
            id,
            organizationId: event.organizationId,
            lineUserId: event.lineUserId,
            displayName: "",
            pictureUrl: null,
            ...profileFields,
            status: sql<"ACTIVE" | "BLOCKED">`CASE WHEN ${superseded} THEN 'BLOCKED' ELSE 'ACTIVE' END`,
            createdAt: now,
          })
          .onConflictDoUpdate({
            target: [users.organizationId, users.lineUserId],
            set: { status: "ACTIVE", ...profileFields },
            setWhere: not(superseded),
          }),
        markProcessed(db, event, now),
      ]);
    });
  });
}

function applyUnfollow(event: StoredEvent) {
  return Effect.gen(function* () {
    const now = yield* (yield* Clock).nowMs;
    yield* query("applyUnfollow", (db) => {
      const superseded = supersededByFollow(db, event);
      const patient = and(eq(users.organizationId, event.organizationId), eq(users.lineUserId, event.lineUserId));
      return db.batch([
        db
          .update(scheduledJobs)
          .set({ status: "SKIPPED" })
          .where(
            and(
              eq(scheduledJobs.status, "PENDING"),
              not(superseded),
              inArray(
                scheduledJobs.userProtocolId,
                db
                  .select({ id: userProtocols.id })
                  .from(userProtocols)
                  .where(inArray(userProtocols.userId, db.select({ id: users.id }).from(users).where(patient))),
              ),
            ),
          ),
        db.update(users).set({ status: "BLOCKED" }).where(and(patient, not(superseded))),
        markProcessed(db, event, now),
      ]);
    });
  });
}

/** A missing or already processed row is a no-op, so a duplicate queue delivery changes nothing. */
function processEvent(message: EventMessage) {
  return Effect.gen(function* () {
    const found = (yield* findEvent(message))[0];
    if (found === undefined || found.processedAt !== null || found.lineUserId === null || found.occurredAt === null) return;
    const event: StoredEvent = { id: found.id, organizationId: message.organizationId, lineUserId: found.lineUserId, occurredAt: found.occurredAt };
    if (found.eventType === "follow") yield* applyFollow(event, yield* fetchProfile(event));
    if (found.eventType === "unfollow") yield* applyUnfollow(event);
  });
}

const decodeMessage = Schema.decodeUnknown(EventMessage);

/** True means ack the message; false means retry it. Log lines carry the clinic id only. */
export function consumeEventMessage(body: unknown) {
  return decodeMessage(body).pipe(
    Effect.flatMap((message) =>
      processEvent(message).pipe(
        Effect.tapErrorCause(() => Effect.logError("event processing failed").pipe(Effect.annotateLogs({ organizationId: message.organizationId }))),
      ),
    ),
    Effect.tapError((error) => (error._tag === "ParseError" ? Effect.logError("event message is malformed") : Effect.void)),
    Effect.as(true),
    Effect.catchAllCause(() => Effect.succeed(false)),
  );
}

import { HttpApiBuilder } from "@effect/platform";
import { and, asc, eq, gt, gte, isNull, lte, sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Effect } from "effect";
import { planExpiryChange, type JobStatus } from "@25pmm/core/expiry";
import { expandSchedule, type ScheduleRule, type Timezone } from "@25pmm/core/schedule";
import * as schema from "@25pmm/db/schema";
import { organizations, protocolDetails, protocols, scheduledJobs, userProtocols, users } from "@25pmm/db/schema";
import { Api, CurrentStaff } from "./api.ts";
import { query } from "./auth.ts";
import {
  ApplicationCancelled,
  ApplicationChanged,
  ApplicationNotFound,
  InvalidExpiry,
  NothingToSend,
  PatientNotFound,
  ProtocolChanged,
  ProtocolNotFound,
  TooManySends,
} from "./errors.ts";
import { checkSchedule, inLiveProtocol, liveProtocol, storedSchedule } from "./protocols.ts";
import { Clock, Crypto, type Db } from "./services.ts";

const DAY_MS = 86_400_000;

// Same ceiling as protocols.expiry_days.
const MAX_APPLICATION_DAYS = 3650;

// The jobs travel to D1 as one JSON value, and a value is limited to 2MB. 10000 sends is about 1.3MB.
const MAX_SENDS = 10_000;

type Slot<Key> = { readonly at: number; readonly key: Key; readonly position: number };

type Expandable<Key> = { readonly key: Key; readonly rule: ScheduleRule };

type Window = { readonly appliedAt: number; readonly expiresAt: number };

const windowFrom = (now: number, expiryDays: number): Window => ({ appliedAt: now, expiresAt: now + expiryDays * DAY_MS });

/** Sorted by instant, then by the message's position, so equal instants keep a stable order. */
function expandSlots<Key>(items: readonly Expandable<Key>[], { appliedAt, expiresAt }: Window, timezone: Timezone): Effect.Effect<Slot<Key>[], TooManySends> {
  return Effect.suspend(() => {
    const slots: Slot<Key>[] = [];
    for (const [position, { key, rule }] of items.entries()) {
      for (const instant of expandSchedule(rule, new Date(appliedAt), new Date(expiresAt), timezone)) {
        slots.push({ at: instant.getTime(), key, position });
      }
      if (slots.length > MAX_SENDS) return Effect.fail(new TooManySends());
    }
    return Effect.succeed(slots.sort((a, b) => a.at - b.at || a.position - b.position));
  });
}

type DetailRow = Parameters<typeof checkSchedule>[0] & { readonly id: string };

function expandableDetails(details: readonly DetailRow[]) {
  // Stored rows passed the schedule rules at save, so a failure here is a defect.
  return Effect.forEach(details, (detail) => Effect.map(checkSchedule(detail), (rule) => ({ key: detail.id, rule }))).pipe(Effect.orDie);
}

const noOrganization = Effect.die("organization of a signed-in session is missing");

export const clinicTimezone = (organizationId: string) =>
  query("findTimezone", (db) => db.select({ timezone: organizations.timezone }).from(organizations).where(eq(organizations.id, organizationId))).pipe(
    // The session joined this organization, so a missing row is a broken invariant, not a client error.
    Effect.flatMap((found) => (found[0] === undefined ? noOrganization : Effect.succeed(found[0].timezone))),
  );

const detailColumns = {
  id: protocolDetails.id,
  repeatType: protocolDetails.repeatType,
  sendTime: protocolDetails.sendTime,
  dayOfWeek: protocolDetails.dayOfWeek,
  dayOfMonth: protocolDetails.dayOfMonth,
  repeatUntil: protocolDetails.repeatUntil,
  repeatValue: protocolDetails.repeatValue,
};

/** Patient, live protocol and its live messages come from one batch, so they are one snapshot. */
function expandApplication(organizationId: string, patientId: string, protocolId: string, now: number) {
  return Effect.gen(function* () {
    const [patient, found, details, timezones] = yield* query("loadApplication", (db) =>
      db.batch([
        db.select({ id: users.id }).from(users).where(and(eq(users.id, patientId), eq(users.organizationId, organizationId))),
        db.select({ expiryDays: protocols.expiryDays }).from(protocols).where(liveProtocol(protocolId, organizationId)),
        db
          .select(detailColumns)
          .from(protocolDetails)
          .where(and(eq(protocolDetails.protocolId, protocolId), isNull(protocolDetails.removedAt), inLiveProtocol(db, protocolId, organizationId)))
          .orderBy(asc(protocolDetails.order), asc(protocolDetails.id)),
        db.select({ timezone: organizations.timezone }).from(organizations).where(eq(organizations.id, organizationId)),
      ]),
    );
    if (patient[0] === undefined) return yield* new PatientNotFound();
    if (found[0] === undefined) return yield* new ProtocolNotFound();
    const timezone = timezones[0]?.timezone;
    if (timezone === undefined) return yield* noOrganization;
    const window = windowFrom(now, found[0].expiryDays);
    const slots = yield* expandSlots(yield* expandableDetails(details), window, timezone);
    return { window, expiryDays: found[0].expiryDays, detailIds: details.map((detail) => detail.id), slots };
  });
}

type Database = Effect.Effect.Success<typeof Db>;

type Job = { readonly jobId: string; readonly detailId: string; readonly at: number };

const liveMessagesUnchanged = (protocolId: string, detailIds: readonly string[]) =>
  sql`(SELECT count(*) FROM protocol_details WHERE protocol_id = ${protocolId} AND removed_at IS NULL) = ${detailIds.length}
    AND (SELECT count(*) FROM protocol_details WHERE protocol_id = ${protocolId} AND removed_at IS NULL AND id IN (SELECT value FROM json_each(${JSON.stringify(detailIds)}))) = ${detailIds.length}`;

function insertJobs(db: Database, id: string, jobs: readonly Job[], where: SQL) {
  return db.insert(scheduledJobs).select(
    sql`SELECT json_extract(j.value, '$.jobId'), ${id}, d.id, d.message_type, d.content, d.preview_url, d.alt_text, 'PENDING', json_extract(j.value, '$.at'), NULL, NULL, 0, NULL
      FROM json_each(${JSON.stringify(jobs)}) j
      JOIN protocol_details d ON d.id = json_extract(j.value, '$.detailId')
      WHERE ${where}`,
  );
}

/**
 * One batch: the guarded application row, then every job copied from the detail rows in SQL.
 * Both statements bind a fixed number of values, because the sends travel as one JSON value.
 */
function applyStatements(
  db: Database,
  input: { readonly id: string; readonly organizationId: string; readonly patientId: string; readonly protocolId: string; readonly expiryDays: number; readonly window: Window; readonly detailIds: readonly string[]; readonly jobs: readonly Job[] },
) {
  const { id, organizationId, patientId, protocolId, expiryDays, window, detailIds, jobs } = input;
  return [
    // Insert-select takes every column in schema order.
    db
      .insert(userProtocols)
      .select(
        sql`SELECT ${id}, ${patientId}, ${protocolId}, ${window.appliedAt}, ${window.expiresAt}, 'ACTIVE'
          WHERE EXISTS (SELECT 1 FROM users WHERE id = ${patientId} AND organization_id = ${organizationId})
            AND EXISTS (SELECT 1 FROM protocols WHERE id = ${protocolId} AND organization_id = ${organizationId} AND archived_at IS NULL AND expiry_days = ${expiryDays})
            AND ${liveMessagesUnchanged(protocolId, detailIds)}`,
      )
      .returning({ id: userProtocols.id }),
    insertJobs(db, id, jobs, sql`EXISTS (SELECT 1 FROM user_protocols WHERE id = ${id})`),
  ] as const;
}

/** Reached through the session org twice: the patient's org and the protocol's org must both match. */
const applicationInOrg = (organizationId: string) =>
  sql`EXISTS (SELECT 1 FROM users WHERE users.id = user_protocols.user_id AND users.organization_id = ${organizationId})
    AND EXISTS (SELECT 1 FROM protocols WHERE protocols.id = user_protocols.protocol_id AND protocols.organization_id = ${organizationId})`;

/** The guard of every write that belongs to one expiry edit: still the value it was planned from, still not removed. */
const applicationUnchanged = (organizationId: string, id: string, expiresAt: number) =>
  sql`EXISTS (SELECT 1 FROM user_protocols WHERE user_protocols.id = ${id} AND user_protocols.expires_at = ${expiresAt} AND user_protocols.status != 'CANCELLED' AND ${applicationInOrg(organizationId)})`;

/** Reads the application through the session org together with what an expiry edit plans from, so it is one snapshot. */
function loadForEdit(organizationId: string, id: string) {
  return query("loadApplicationForEdit", (db) =>
    db.batch([
      db
        .select({ protocolId: userProtocols.protocolId, appliedAt: userProtocols.appliedAt, expiresAt: userProtocols.expiresAt, status: userProtocols.status })
        .from(userProtocols)
        .where(and(eq(userProtocols.id, id), applicationInOrg(organizationId))),
      db
        .select(detailColumns)
        .from(protocolDetails)
        .where(
          and(
            isNull(protocolDetails.removedAt),
            sql`EXISTS (SELECT 1 FROM user_protocols WHERE user_protocols.id = ${id} AND user_protocols.protocol_id = protocol_details.protocol_id AND ${applicationInOrg(organizationId)})`,
          ),
        )
        .orderBy(asc(protocolDetails.order), asc(protocolDetails.id)),
      db
        .select({ detailId: scheduledJobs.detailId, scheduledAt: scheduledJobs.scheduledAt, status: scheduledJobs.status })
        .from(scheduledJobs)
        .where(
          and(
            eq(scheduledJobs.userProtocolId, id),
            sql`EXISTS (SELECT 1 FROM user_protocols WHERE user_protocols.id = ${id} AND ${applicationInOrg(organizationId)})`,
          ),
        ),
      db.select({ timezone: organizations.timezone }).from(organizations).where(eq(organizations.id, organizationId)),
    ]),
  );
}

function editStatements(
  db: Database,
  input: {
    readonly organizationId: string;
    readonly id: string;
    readonly protocolId: string;
    readonly detailIds: readonly string[];
    readonly oldExpiresAt: number;
    readonly newExpiresAt: number;
    readonly now: number;
    readonly jobs: readonly Job[];
  },
) {
  const { organizationId, id, protocolId, detailIds, oldExpiresAt, newExpiresAt, now, jobs } = input;
  const shortening = newExpiresAt < oldExpiresAt;
  const unchanged = applicationUnchanged(organizationId, id, oldExpiresAt);
  // Only an extension reads the messages, so only an extension depends on them being the same at write time.
  const messagesUnchanged = shortening ? sql`1` : liveMessagesUnchanged(protocolId, detailIds);
  return [
    insertJobs(
      db,
      id,
      jobs,
      sql`${unchanged} AND ${messagesUnchanged}
        AND NOT EXISTS (SELECT 1 FROM scheduled_jobs s WHERE s.user_protocol_id = ${id} AND s.detail_id = d.id AND s.scheduled_at = json_extract(j.value, '$.at'))`,
    ),
    db
      .update(scheduledJobs)
      .set({ status: "SKIPPED" })
      .where(
        and(
          eq(scheduledJobs.userProtocolId, id),
          eq(scheduledJobs.status, "PENDING"),
          gt(scheduledJobs.scheduledAt, now),
          gte(scheduledJobs.scheduledAt, newExpiresAt),
          shortening ? unchanged : sql`0`,
        ),
      ),
    // Last, so a concurrent edit that planned from the old value finds the new one and writes nothing.
    db
      .update(userProtocols)
      .set({ expiresAt: newExpiresAt, status: newExpiresAt > now ? "ACTIVE" : "COMPLETED" })
      .where(
        and(
          eq(userProtocols.id, id),
          eq(userProtocols.expiresAt, oldExpiresAt),
          sql`${userProtocols.status} != 'CANCELLED'`,
          applicationInOrg(organizationId),
          messagesUnchanged,
        ),
      )
      .returning({ id: userProtocols.id }),
  ] as const;
}

type ExtensionPlan = {
  readonly details: readonly DetailRow[];
  readonly existing: readonly { readonly scheduledAt: number; readonly status: JobStatus }[];
  readonly appliedAt: number;
  readonly newExpiresAt: number;
  readonly now: number;
  readonly timezone: Timezone;
  readonly newJobId: () => string;
};

function planExtensionJobs({ details, existing, appliedAt, newExpiresAt, now, timezone, newJobId }: ExtensionPlan) {
  return Effect.gen(function* () {
    const slots = yield* expandSlots(yield* expandableDetails(details), { appliedAt, expiresAt: newExpiresAt }, timezone);
    // Every job counts as taken, whatever its status or message, so an instant is never given a second job.
    const taken = existing.map((job) => ({ scheduledAt: new Date(job.scheduledAt), status: job.status }));
    const jobs: Job[] = [];
    for (const detail of details) {
      const plan = planExpiryChange({
        expansion: slots.filter((slot) => slot.key === detail.id).map((slot) => new Date(slot.at)),
        jobs: taken,
        newExpiry: new Date(newExpiresAt),
        now: new Date(now),
      });
      for (const instant of plan.inserts) jobs.push({ jobId: newJobId(), detailId: detail.id, at: instant.getTime() });
    }
    return jobs;
  });
}

const findApplication = (organizationId: string, id: string) =>
  query("findApplication", (db) => db.select({ status: userProtocols.status }).from(userProtocols).where(and(eq(userProtocols.id, id), applicationInOrg(organizationId))));

/** Sets ACTIVE applications past their expiry to COMPLETED. Jobs are not touched: dispatch owns their status. */
export async function completeExpired(d1: D1Database, nowMs: number): Promise<{ completedCount: number }> {
  const completed = await drizzle(d1, { schema })
    .update(userProtocols)
    .set({ status: "COMPLETED" })
    .where(and(eq(userProtocols.status, "ACTIVE"), lte(userProtocols.expiresAt, nowMs)))
    .returning({ id: userProtocols.id });
  return { completedCount: completed.length };
}

export const ApplyGroupLive = HttpApiBuilder.group(Api, "apply", (handlers) =>
  handlers
    .handle("overview", ({ payload }) =>
      Effect.gen(function* () {
        const { organizationId } = yield* CurrentStaff;
        const now = yield* (yield* Clock).nowMs;
        const items = yield* Effect.forEach(payload.messages, (message, key) => storedSchedule(message).pipe(Effect.flatMap(checkSchedule), Effect.map((rule) => ({ key, rule }))));
        const window = windowFrom(now, payload.expiryDays);
        const slots = yield* expandSlots(items, window, yield* clinicTimezone(organizationId));
        return { ...window, sends: slots.map((slot) => ({ scheduledAt: slot.at, messageIndex: slot.key })) };
      }),
    )
    .handle("preview", ({ payload }) =>
      Effect.gen(function* () {
        const { organizationId } = yield* CurrentStaff;
        const now = yield* (yield* Clock).nowMs;
        const { window, slots } = yield* expandApplication(organizationId, payload.patientId, payload.protocolId, now);
        return { ...window, sends: slots.map((slot) => ({ scheduledAt: slot.at, messageId: slot.key })) };
      }),
    )
    .handle("confirm", ({ payload }) =>
      Effect.gen(function* () {
        const { organizationId } = yield* CurrentStaff;
        const now = yield* (yield* Clock).nowMs;
        const { window, expiryDays, detailIds, slots } = yield* expandApplication(organizationId, payload.patientId, payload.protocolId, now);
        if (slots.length === 0) return yield* new NothingToSend();
        const crypto = yield* Crypto;
        const id = crypto.uuid();
        const jobs = slots.map((slot) => ({ jobId: crypto.uuid(), detailId: slot.key, at: slot.at }));
        const [created] = yield* query("applyProtocol", (db) =>
          db.batch(
            applyStatements(db, { id, organizationId, patientId: payload.patientId, protocolId: payload.protocolId, expiryDays, window, detailIds, jobs }),
          ),
        );
        if (created.length === 0) return yield* new ProtocolChanged();
        return { id, jobCount: jobs.length };
      }),
    )
    .handle("editExpiry", ({ path, payload }) =>
      Effect.gen(function* () {
        const { organizationId } = yield* CurrentStaff;
        const now = yield* (yield* Clock).nowMs;
        const [found, details, existing, timezones] = yield* loadForEdit(organizationId, path.id);
        const app = found[0];
        if (app === undefined) return yield* new ApplicationNotFound();
        if (app.status === "CANCELLED") return yield* new ApplicationCancelled();
        const newExpiresAt = payload.expiresAt;
        if (newExpiresAt <= app.appliedAt || newExpiresAt > app.appliedAt + MAX_APPLICATION_DAYS * DAY_MS) return yield* new InvalidExpiry();
        if (newExpiresAt === app.expiresAt) return;
        const timezone = timezones[0]?.timezone;
        if (timezone === undefined) return yield* noOrganization;
        const crypto = yield* Crypto;
        const jobs =
          newExpiresAt > app.expiresAt
            ? yield* planExtensionJobs({ details, existing, appliedAt: app.appliedAt, newExpiresAt, now, timezone, newJobId: crypto.uuid })
            : [];
        const results = yield* query("editApplicationExpiry", (db) =>
          db.batch(
            editStatements(db, {
              organizationId,
              id: path.id,
              protocolId: app.protocolId,
              detailIds: details.map((detail) => detail.id),
              oldExpiresAt: app.expiresAt,
              newExpiresAt,
              now,
              jobs,
            }),
          ),
        );
        if (results[2].length === 0) return yield* new ApplicationChanged();
      }),
    )
    .handle("remove", ({ path }) =>
      Effect.gen(function* () {
        const { organizationId } = yield* CurrentStaff;
        const [, cancelled] = yield* query("removeApplication", (db) =>
          db.batch([
            // Before the status flips, so the guard still sees the old status.
            db
              .update(scheduledJobs)
              .set({ status: "SKIPPED" })
              .where(
                and(
                  eq(scheduledJobs.userProtocolId, path.id),
                  eq(scheduledJobs.status, "PENDING"),
                  sql`EXISTS (SELECT 1 FROM user_protocols WHERE user_protocols.id = ${path.id} AND user_protocols.status != 'CANCELLED' AND ${applicationInOrg(organizationId)})`,
                ),
              ),
            db
              .update(userProtocols)
              .set({ status: "CANCELLED" })
              .where(and(eq(userProtocols.id, path.id), sql`${userProtocols.status} != 'CANCELLED'`, applicationInOrg(organizationId)))
              .returning({ id: userProtocols.id }),
          ]),
        );
        if (cancelled.length > 0) return;
        const [stillThere] = yield* findApplication(organizationId, path.id);
        return yield* stillThere === undefined ? new ApplicationNotFound() : new ApplicationCancelled();
      }),
    ),
);

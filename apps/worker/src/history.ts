import { HttpApiBuilder } from "@effect/platform";
import { and, count, desc, eq, gte, inArray, lt, min, or } from "drizzle-orm";
import { Effect } from "effect";
import { localDayStart, localDaysBetween, type Timezone } from "@25pmm/core/schedule";
import { protocols, scheduledJobs, userProtocols, users } from "@25pmm/db/schema";
import { Api, CurrentStaff, encodeHistoryCursor, type HistoryQuery } from "./api.ts";
import { clinicTimezone } from "./apply.ts";
import { query } from "./auth.ts";
import { PatientNotFound } from "./errors.ts";
import { idAs, inOrg, jobMessageColumns } from "./dashboard.ts";
import { Clock, type Db } from "./services.ts";

type Database = Effect.Effect.Success<typeof Db>;

const FIRST_PAGE: HistoryQuery = { range: "all", limit: 20 };

const rangeDays = { "7d": 7, "30d": 30, all: null } as const;

const patientColumns = {
  id: users.id,
  displayName: users.displayName,
  pictureUrl: users.pictureUrl,
  customName: users.customName,
  status: users.status,
  createdAt: users.createdAt,
};

type HistoryScope = { readonly organizationId: string; readonly patientId: string; readonly filter: HistoryQuery; readonly now: Date; readonly timezone: Timezone };

function historyConditions({ organizationId, patientId, filter, now, timezone }: HistoryScope) {
  const days = rangeDays[filter.range];
  const { cursor } = filter;
  return and(
    inOrg(organizationId),
    eq(userProtocols.userId, patientId),
    lt(scheduledJobs.scheduledAt, localDayStart(now, 1, timezone).getTime()),
    days === null ? undefined : gte(scheduledJobs.scheduledAt, localDayStart(now, 1 - days, timezone).getTime()),
    filter.status === undefined ? undefined : eq(scheduledJobs.status, filter.status),
    filter.protocolId === undefined ? undefined : eq(userProtocols.protocolId, filter.protocolId),
    cursor === undefined ? undefined : or(lt(scheduledJobs.scheduledAt, cursor.scheduledAt), and(eq(scheduledJobs.scheduledAt, cursor.scheduledAt), lt(scheduledJobs.id, cursor.jobId))),
  );
}

/** Fetches one row past the limit, which is how a next page is known to exist. */
function historyStatement(db: Database, input: HistoryScope) {
  return db
    .select(jobMessageColumns)
    .from(scheduledJobs)
    .innerJoin(userProtocols, eq(scheduledJobs.userProtocolId, userProtocols.id))
    .innerJoin(users, eq(userProtocols.userId, users.id))
    .innerJoin(protocols, eq(userProtocols.protocolId, protocols.id))
    .where(historyConditions(input))
    .orderBy(desc(scheduledJobs.scheduledAt), desc(scheduledJobs.id))
    .limit(input.filter.limit + 1);
}

function pageOf<Item extends { readonly jobId: string; readonly scheduledAt: number }>(fetched: readonly Item[], limit: number) {
  const items = fetched.slice(0, limit);
  const last = items.at(-1);
  return { items, nextCursor: fetched.length > limit && last !== undefined ? encodeHistoryCursor({ scheduledAt: last.scheduledAt, jobId: last.jobId }) : null };
}

type ApplicationWindow = { readonly appliedAt: number; readonly expiresAt: number };

function applicationDays({ appliedAt, expiresAt }: ApplicationWindow, now: Date, timezone: Timezone) {
  const durationDays = Math.max(1, localDaysBetween(new Date(appliedAt), new Date(expiresAt), timezone));
  const day = Math.min(Math.max(localDaysBetween(new Date(appliedAt), now, timezone) + 1, 1), durationDays);
  return { day, durationDays };
}

export const HistoryGroupLive = HttpApiBuilder.group(Api, "history", (handlers) =>
  handlers
    .handle("patient", ({ path }) =>
      Effect.gen(function* () {
        const { organizationId } = yield* CurrentStaff;
        const now = new Date(yield* (yield* Clock).nowMs);
        const timezone = yield* clinicTimezone(organizationId);
        const scope = { organizationId, patientId: path.id, filter: FIRST_PAGE, now, timezone };
        const [patients, applications, nextSends, fetched, totals] = yield* query("patientDetail", (db) =>
          db.batch([
            db.select(patientColumns).from(users).where(and(eq(users.id, path.id), eq(users.organizationId, organizationId))),
            db
              .select({
                id: idAs(userProtocols.id, "application_id"),
                protocolId: idAs(protocols.id, "protocol_id"),
                protocolName: protocols.name,
                status: userProtocols.status,
                appliedAt: userProtocols.appliedAt,
                expiresAt: userProtocols.expiresAt,
              })
              .from(userProtocols)
              .innerJoin(users, eq(userProtocols.userId, users.id))
              .innerJoin(protocols, eq(userProtocols.protocolId, protocols.id))
              .where(and(inOrg(organizationId), eq(userProtocols.userId, path.id)))
              .orderBy(desc(userProtocols.appliedAt), desc(userProtocols.id)),
            // Dispatch sends only for an ACTIVE application, so another status has no next send.
            db
              .select({ applicationId: scheduledJobs.userProtocolId, nextSendAt: min(scheduledJobs.scheduledAt) })
              .from(scheduledJobs)
              .innerJoin(userProtocols, eq(scheduledJobs.userProtocolId, userProtocols.id))
              .innerJoin(users, eq(userProtocols.userId, users.id))
              .innerJoin(protocols, eq(userProtocols.protocolId, protocols.id))
              .where(
                and(
                  inOrg(organizationId),
                  eq(userProtocols.userId, path.id),
                  eq(userProtocols.status, "ACTIVE"),
                  inArray(scheduledJobs.status, ["PENDING", "QUEUED"]),
                  gte(scheduledJobs.scheduledAt, now.getTime()),
                ),
              )
              .groupBy(scheduledJobs.userProtocolId),
            historyStatement(db, scope),
            db
              .select({ count: count() })
              .from(scheduledJobs)
              .innerJoin(userProtocols, eq(scheduledJobs.userProtocolId, userProtocols.id))
              .innerJoin(users, eq(userProtocols.userId, users.id))
              .innerJoin(protocols, eq(userProtocols.protocolId, protocols.id))
              .where(historyConditions(scope)),
          ]),
        );
        const [patient] = patients;
        if (patient === undefined) return yield* new PatientNotFound();
        const nextSendAt = new Map(nextSends.map((row) => [row.applicationId, row.nextSendAt]));
        return {
          patient,
          historyCount: totals[0]?.count ?? 0,
          applications: applications.map((application) => ({ ...application, ...applicationDays(application, now, timezone), nextSendAt: nextSendAt.get(application.id) ?? null })),
          history: pageOf(fetched, FIRST_PAGE.limit),
        };
      }),
    )
    .handle("history", ({ path, urlParams }) =>
      Effect.gen(function* () {
        const { organizationId } = yield* CurrentStaff;
        const now = new Date(yield* (yield* Clock).nowMs);
        const timezone = yield* clinicTimezone(organizationId);
        const [patients, fetched] = yield* query("patientHistory", (db) =>
          db.batch([
            db.select({ id: users.id }).from(users).where(and(eq(users.id, path.id), eq(users.organizationId, organizationId))),
            historyStatement(db, { organizationId, patientId: path.id, filter: urlParams, now, timezone }),
          ]),
        );
        if (patients[0] === undefined) return yield* new PatientNotFound();
        return pageOf(fetched, urlParams.limit);
      }),
    ),
);

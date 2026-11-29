import { HttpApiBuilder } from "@effect/platform";
import { and, asc, desc, eq, gte, lt, ne, sql, type SQL } from "drizzle-orm";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import { localDayStart } from "@25pmm/core/schedule";
import { organizations, protocols, scheduledJobs, userProtocols, users } from "@25pmm/db/schema";
import { Api, CurrentStaff } from "./api.ts";
import { clinicTimezone } from "./apply.ts";
import { query } from "./auth.ts";
import { noRealName } from "./patients.ts";
import { Clock } from "./services.ts";

const RECENT_COMPLETED_LIMIT = 5;
const RATE_WINDOW_DAYS = 7;

/** Jobs and applications carry no organization, so a row is the clinic's only when both its patient and its protocol are. */
export const inOrg = (organizationId: string) => and(eq(users.organizationId, organizationId), eq(protocols.organizationId, organizationId));

// D1 batch returns rows keyed by column name, so each joined id needs its own alias.
export const idAs = (column: AnySQLiteColumn, alias: string) => sql<string>`${column}`.as(alias);

/** Dispatch parks "sending" in last_error of a QUEUED row, so only a FAILED row may show it. */
export const jobMessageColumns = {
  jobId: idAs(scheduledJobs.id, "job_id"),
  scheduledAt: scheduledJobs.scheduledAt,
  sentAt: scheduledJobs.sentAt,
  protocolId: idAs(protocols.id, "protocol_id"),
  protocolName: protocols.name,
  messageType: scheduledJobs.messageType,
  content: scheduledJobs.content,
  previewUrl: scheduledJobs.previewUrl,
  altText: scheduledJobs.altText,
  status: scheduledJobs.status,
  lastError: sql<string | null>`CASE WHEN ${scheduledJobs.status} = 'FAILED' THEN ${scheduledJobs.lastError} END`,
};

const countOf = (condition: SQL) => sql<number>`coalesce(sum(${condition}), 0)`;

const patientColumns = { patientId: idAs(users.id, "patient_id"), displayName: users.displayName, customName: users.customName };

const isPending = (status: string) => status === "PENDING" || status === "QUEUED";

export const DashboardGroupLive = HttpApiBuilder.group(Api, "dashboard", (handlers) =>
  handlers.handle("get", () =>
    Effect.gen(function* () {
      const { organizationId } = yield* CurrentStaff;
      const now = new Date(yield* (yield* Clock).nowMs);
      const timezone = yield* clinicTimezone(organizationId);
      const todayStart = localDayStart(now, 0, timezone).getTime();
      const tomorrowStart = localDayStart(now, 1, timezone).getTime();
      const rateStart = localDayStart(now, 1 - RATE_WINDOW_DAYS, timezone).getTime();
      const [patientCounts, applicationCounts, rateCounts, todayRows, completed, clinic] = yield* query("dashboard", (db) =>
        db.batch([
          db
            .select({ active: countOf(sql`${users.status} = 'ACTIVE'`), withoutName: countOf(sql`${users.status} = 'ACTIVE' AND ${noRealName}`) })
            .from(users)
            .where(eq(users.organizationId, organizationId)),
          db
            .select({ protocolsInUse: sql<number>`count(DISTINCT ${userProtocols.protocolId})`, applications: sql<number>`count(*)` })
            .from(userProtocols)
            .innerJoin(users, eq(userProtocols.userId, users.id))
            .innerJoin(protocols, eq(userProtocols.protocolId, protocols.id))
            .where(and(eq(userProtocols.status, "ACTIVE"), inOrg(organizationId))),
          db
            .select({ sent: countOf(sql`${scheduledJobs.status} = 'SENT'`), failed: countOf(sql`${scheduledJobs.status} = 'FAILED'`) })
            .from(scheduledJobs)
            .innerJoin(userProtocols, eq(scheduledJobs.userProtocolId, userProtocols.id))
            .innerJoin(users, eq(userProtocols.userId, users.id))
            .innerJoin(protocols, eq(userProtocols.protocolId, protocols.id))
            .where(and(inOrg(organizationId), gte(scheduledJobs.scheduledAt, rateStart), lt(scheduledJobs.scheduledAt, tomorrowStart))),
          db
            .select({ ...jobMessageColumns, ...patientColumns })
            .from(scheduledJobs)
            .innerJoin(userProtocols, eq(scheduledJobs.userProtocolId, userProtocols.id))
            .innerJoin(users, eq(userProtocols.userId, users.id))
            .innerJoin(protocols, eq(userProtocols.protocolId, protocols.id))
            .where(and(inOrg(organizationId), gte(scheduledJobs.scheduledAt, todayStart), lt(scheduledJobs.scheduledAt, tomorrowStart), ne(scheduledJobs.status, "SKIPPED")))
            .orderBy(asc(scheduledJobs.scheduledAt), asc(scheduledJobs.id)),
          db
            .select({
              applicationId: idAs(userProtocols.id, "application_id"),
              ...patientColumns,
              protocolId: idAs(protocols.id, "protocol_id"),
              protocolName: protocols.name,
              appliedAt: userProtocols.appliedAt,
              expiresAt: userProtocols.expiresAt,
            })
            .from(userProtocols)
            .innerJoin(users, eq(userProtocols.userId, users.id))
            .innerJoin(protocols, eq(userProtocols.protocolId, protocols.id))
            .where(and(eq(userProtocols.status, "COMPLETED"), inOrg(organizationId)))
            // There is no completedAt column, and an application completes once its expiry passes.
            .orderBy(desc(userProtocols.expiresAt), desc(userProtocols.id))
            .limit(RECENT_COMPLETED_LIMIT),
          db.select({ rejected: organizations.lineTokenRejected }).from(organizations).where(eq(organizations.id, organizationId)),
        ]),
      );
      const people = patientCounts[0] ?? { active: 0, withoutName: 0 };
      const applications = applicationCounts[0] ?? { protocolsInUse: 0, applications: 0 };
      const { sent, failed } = rateCounts[0] ?? { sent: 0, failed: 0 };
      const upcoming = todayRows.filter((row) => isPending(row.status));
      const sentToday = todayRows.filter((row) => row.status === "SENT").reverse();
      const failedToday = todayRows.filter((row) => row.status === "FAILED").reverse();
      return {
        activePatients: people.active,
        activePatientsWithoutName: people.withoutName,
        protocolsInUse: applications.protocolsInUse,
        activeApplications: applications.applications,
        today: { sent: sentToday.length, pending: upcoming.length, failed: failedToday.length, total: sentToday.length + upcoming.length + failedToday.length },
        successRate7d: { rate: sent + failed === 0 ? null : sent / (sent + failed), sent, failed },
        upcoming,
        sent: sentToday,
        failed: failedToday,
        recentCompleted: completed,
        lineTokenRejected: clinic[0]?.rejected === 1,
      };
    }),
  ),
);

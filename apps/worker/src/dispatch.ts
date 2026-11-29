import { and, asc, eq, exists, inArray, lt, lte, sql } from "drizzle-orm";
import { Effect, Either, Option, Redacted, Schema } from "effect";
import { organizations, scheduledJobs, userProtocols, users } from "@25pmm/db/schema";
import { completeExpired } from "./apply.ts";
import { query } from "./auth.ts";
import { resolveMedia } from "./media.ts";
import { decryptChannel } from "./settings.ts";
import { Clock, DispatchQueue, LineClient, toLineMessage, type DispatchMessage, type PushMessage } from "./services.ts";

const CLAIM_LIMIT = 100;
const CLAIM_WINDOW_MS = 120_000;
const QUEUED_TIMEOUT_MS = 30 * 60_000;
const BACKOFF_BASE_SECONDS = 30;
const BACKOFF_CAP_SECONDS = 43_200;

/** Written to last_error while one delivery is sending; no other writer uses this value. */
const SENDING = "sending";
const notLeased = sql`${scheduledJobs.lastError} IS NOT ${SENDING}`;

export type SkipReason = "not queued" | "patient not active" | "application not active" | "expiry shortened" | "cancelled";

export type Settled = { readonly kind: "ack" } | { readonly kind: "retry"; readonly delaySeconds: number };

const ack: Settled = { kind: "ack" };
const retryAfter = (attempts: number): Settled => ({
  kind: "retry",
  delaySeconds: Math.min(BACKOFF_BASE_SECONDS * 2 ** (attempts - 1), BACKOFF_CAP_SECONDS),
});

const claimDue = (now: number) =>
  query("claimDueJobs", (db) =>
    db
      .update(scheduledJobs)
      .set({ status: "QUEUED", queuedAt: now, lastError: null })
      .where(
        and(
          eq(scheduledJobs.status, "PENDING"),
          inArray(
            scheduledJobs.id,
            db
              .select({ id: scheduledJobs.id })
              .from(scheduledJobs)
              .where(and(eq(scheduledJobs.status, "PENDING"), lte(scheduledJobs.scheduledAt, now + CLAIM_WINDOW_MS)))
              .orderBy(asc(scheduledJobs.scheduledAt))
              .limit(CLAIM_LIMIT),
          ),
        ),
      )
      .returning({ id: scheduledJobs.id, scheduledAt: scheduledJobs.scheduledAt }),
  );

const claimAndEnqueue = (now: number) =>
  Effect.gen(function* () {
    const claimed = yield* claimDue(now);
    if (claimed.length === 0) return;
    // Rounded up so a job is never delivered before it is due.
    const messages: DispatchMessage[] = claimed.map((row) => ({ jobId: row.id, delaySeconds: Math.max(0, Math.ceil((row.scheduledAt - now) / 1000)) }));
    yield* (yield* DispatchQueue).sendBatch(messages);
  });

const returnStaleQueued = (now: number) =>
  query("returnStaleQueued", (db) =>
    db
      .update(scheduledJobs)
      .set({ status: "PENDING", queuedAt: null })
      .where(and(eq(scheduledJobs.status, "QUEUED"), lt(scheduledJobs.queuedAt, now - QUEUED_TIMEOUT_MS))),
  );

/** Claim errors are rethrown only after the sweep and the completion ran, so one failure does not stall the others. */
export const dispatchCron = (d1: D1Database) =>
  Effect.gen(function* () {
    const now = yield* (yield* Clock).nowMs;
    const claimed = yield* Effect.exit(claimAndEnqueue(now));
    yield* returnStaleQueued(now);
    yield* Effect.promise(() => completeExpired(d1, now));
    return yield* claimed;
  });

const DispatchBody = Schema.Struct({ jobId: Schema.String });
const decodeBody = Schema.decodeUnknownEither(DispatchBody, { onExcessProperty: "error" });

/** Writes only while this delivery still holds the send lease. */
const settleLeased = (jobId: string, changes: Partial<typeof scheduledJobs.$inferInsert>) =>
  query("settleLeasedJob", (db) =>
    db
      .update(scheduledJobs)
      .set(changes)
      .where(and(eq(scheduledJobs.id, jobId), eq(scheduledJobs.status, "QUEUED"), eq(scheduledJobs.lastError, SENDING))),
  );

const lease = (jobId: string) =>
  query("leaseJob", (db) =>
    db
      .update(scheduledJobs)
      .set({ lastError: SENDING, attemptCount: sql`${scheduledJobs.attemptCount} + 1` })
      .where(
        and(
          eq(scheduledJobs.id, jobId),
          eq(scheduledJobs.status, "QUEUED"),
          notLeased,
          exists(
            db
              .select({ one: sql`1` })
              .from(userProtocols)
              .innerJoin(users, eq(users.id, userProtocols.userId))
              .where(
                and(
                  eq(userProtocols.id, scheduledJobs.userProtocolId),
                  eq(userProtocols.status, "ACTIVE"),
                  eq(users.status, "ACTIVE"),
                  lt(scheduledJobs.scheduledAt, userProtocols.expiresAt),
                ),
              ),
          ),
        ),
      )
      .returning({
        messageType: scheduledJobs.messageType,
        content: scheduledJobs.content,
        previewUrl: scheduledJobs.previewUrl,
        altText: scheduledJobs.altText,
        userProtocolId: scheduledJobs.userProtocolId,
        scheduledAt: scheduledJobs.scheduledAt,
      }),
  );

const findJobState = (jobId: string) =>
  query("findJobState", (db) =>
    db
      .select({
        status: scheduledJobs.status,
        lastError: scheduledJobs.lastError,
        scheduledAt: scheduledJobs.scheduledAt,
        applicationStatus: userProtocols.status,
        expiresAt: userProtocols.expiresAt,
        patientStatus: users.status,
      })
      .from(scheduledJobs)
      .innerJoin(userProtocols, eq(userProtocols.id, scheduledJobs.userProtocolId))
      .innerJoin(users, eq(users.id, userProtocols.userId))
      .where(eq(scheduledJobs.id, jobId))
      .limit(1),
  );

type JobState = Effect.Effect.Success<ReturnType<typeof findJobState>>[number];

function skipReason(state: JobState): Option.Option<SkipReason> {
  if (state.patientStatus !== "ACTIVE") return Option.some("patient not active");
  if (state.applicationStatus === "CANCELLED") return Option.some("cancelled");
  if (state.scheduledAt >= state.expiresAt) return Option.some("expiry shortened");
  if (state.applicationStatus !== "ACTIVE") return Option.some("application not active");
  return Option.none();
}

/** Reached when the lease found no row: the job is already settled, leased elsewhere, or no longer sendable. */
const settleUnleased = (jobId: string, attempts: number) =>
  Effect.gen(function* () {
    const state = (yield* findJobState(jobId))[0];
    if (state === undefined || state.status !== "QUEUED" || state.lastError === SENDING) return ack;
    const reason = skipReason(state);
    // The state changed between the two reads, so let the redelivery decide.
    if (Option.isNone(reason)) return retryAfter(attempts);
    yield* query("skipJob", (db) =>
      db
        .update(scheduledJobs)
        .set({ status: "SKIPPED", lastError: reason.value })
        .where(and(eq(scheduledJobs.id, jobId), eq(scheduledJobs.status, "QUEUED"), notLeased)),
    );
    return ack;
  });

const findRecipient = (userProtocolId: string) =>
  query("findRecipient", (db) =>
    db
      .select({ organizationId: users.organizationId, lineUserId: users.lineUserId, token: organizations.lineChannelToken, keyVersion: organizations.keyVersion })
      .from(userProtocols)
      .innerJoin(users, eq(users.id, userProtocols.userId))
      .innerJoin(organizations, eq(organizations.id, users.organizationId))
      .where(eq(userProtocols.id, userProtocolId))
      .limit(1),
  );

function sendLeased(jobId: string, attempts: number, job: PushMessage & { readonly userProtocolId: string; readonly scheduledAt: number }) {
  return Effect.gen(function* () {
    if (Option.isNone(toLineMessage(job))) {
      yield* settleLeased(jobId, { status: "FAILED", lastError: "invalid flex content" });
      return ack;
    }
    const recipient = (yield* findRecipient(job.userProtocolId))[0];
    if (recipient === undefined) return yield* Effect.die(new Error("recipient row is missing"));
    const message = yield* resolveMedia(job, recipient.organizationId, job.scheduledAt);
    if (Option.isNone(message)) {
      yield* settleLeased(jobId, { status: "FAILED", lastError: "invalid media reference" });
      return ack;
    }
    const token = yield* decryptChannel("line_channel_token", recipient.organizationId, recipient.keyVersion, recipient.token);
    const outcome = yield* (yield* LineClient).push({ token: Redacted.make(token), lineUserId: recipient.lineUserId, retryKey: jobId, message: message.value });
    switch (outcome._tag) {
      case "Accepted": {
        const now = yield* (yield* Clock).nowMs;
        yield* settleLeased(jobId, { status: "SENT", sentAt: now, lastError: null });
        return ack;
      }
      case "Rejected":
        yield* settleLeased(jobId, { status: "FAILED", lastError: `line ${outcome.status}` });
        return ack;
      case "Retryable":
        yield* settleLeased(jobId, { lastError: outcome.reason });
        return retryAfter(attempts);
    }
  });
}

function processJob(jobId: string, attempts: number) {
  return Effect.gen(function* () {
    const leased = (yield* lease(jobId))[0];
    if (leased === undefined) return yield* settleUnleased(jobId, attempts);
    return yield* sendLeased(jobId, attempts, leased).pipe(
      // Frees the lease so the redelivery is not mistaken for a send in flight.
      Effect.tapErrorCause(() => settleLeased(jobId, { lastError: "internal error" }).pipe(Effect.ignore)),
    );
  });
}

/** Log lines carry the job id only. */
export function consumeDispatchMessage(body: unknown, attempts: number) {
  const decoded = decodeBody(body);
  if (Either.isLeft(decoded)) return Effect.logError("dispatch message is malformed").pipe(Effect.as(ack as Settled));
  const { jobId } = decoded.right;
  return processJob(jobId, attempts).pipe(
    Effect.tapErrorCause(() => Effect.logError("dispatch failed").pipe(Effect.annotateLogs({ jobId }))),
    Effect.catchAllCause(() => Effect.succeed(retryAfter(attempts))),
  );
}

export type DispatchAlert = (alert: { readonly jobId: string; readonly organizationId: string }) => void;

export const logAlert: DispatchAlert = ({ jobId, organizationId }) => console.error(JSON.stringify({ alert: "dispatch dead letter", jobId, organizationId }));

const findJobOrganization = (jobId: string) =>
  query("findJobOrganization", (db) =>
    db
      .select({ organizationId: users.organizationId })
      .from(scheduledJobs)
      .innerJoin(userProtocols, eq(userProtocols.id, scheduledJobs.userProtocolId))
      .innerJoin(users, eq(users.id, userProtocols.userId))
      .where(eq(scheduledJobs.id, jobId))
      .limit(1),
  );

/** Only a QUEUED job nobody is sending is failed; a sender that still holds the lease settles its own job. */
export function consumeDeadLetter(body: unknown, alert: DispatchAlert) {
  const decoded = decodeBody(body);
  if (Either.isLeft(decoded)) return Effect.logError("dead letter is not a dispatch message").pipe(Effect.as(ack as Settled));
  const { jobId } = decoded.right;
  return Effect.gen(function* () {
    const found = (yield* findJobOrganization(jobId))[0];
    if (found === undefined) return ack;
    const failed = yield* query("failDeadLetter", (db) =>
      db
        .update(scheduledJobs)
        .set({ status: "FAILED", lastError: sql`COALESCE(${scheduledJobs.lastError}, 'dead lettered')` })
        .where(and(eq(scheduledJobs.id, jobId), eq(scheduledJobs.status, "QUEUED"), notLeased))
        .returning({ id: scheduledJobs.id }),
    );
    if (failed.length > 0) alert({ jobId, organizationId: found.organizationId });
    return ack;
  }).pipe(Effect.catchAll(() => Effect.succeed(retryAfter(1))));
}

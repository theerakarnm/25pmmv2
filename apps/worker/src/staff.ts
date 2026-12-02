import { HttpApiBuilder, HttpServerResponse } from "@effect/platform";
import { and, eq, exists, gt, inArray, ne, or, sql } from "drizzle-orm";
import { Context, Effect, Redacted } from "effect";
import { auditLogs, sessions, staffUsers } from "@25pmm/db/schema";
import { Api, CurrentStaff, type CurrentStaffValue } from "./api.ts";
import { query } from "./auth.ts";
import { encodeBase64Url } from "./base64url.ts";
import { CannotChangeSelf, EmailTaken, InvalidInviteToken, LastAdmin, StaffAlreadyActive, StaffNotFound } from "./errors.ts";
import { hashPassword } from "./password.ts";
import { Clock, Crypto, CryptoLive, Db } from "./services.ts";

const INVITE_TOKEN_BYTES = 32;
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function issueInvite() {
  return Effect.runPromise(newInviteToken.pipe(Effect.provide(CryptoLive)));
}

const noStore = { "cache-control": "no-store" };

/** Only the hash is stored, so a database read cannot be turned into a sign-in link. */
const newInviteToken = Effect.gen(function* () {
  const crypto = yield* Crypto;
  const token = encodeBase64Url(crypto.randomBytes(INVITE_TOKEN_BYTES));
  return { token, tokenHash: yield* crypto.sha256Hex(token), setPasswordPath: `/staff/set-password?token=${token}` };
});

type Role = (typeof staffUsers.$inferSelect)["role"];
type Database = Context.Tag.Service<typeof Db>;

/**
 * One predicate guards every write that touches a person, so a refused change writes nothing.
 * INVITED admins cannot sign in, so only an ACTIVE admin counts as the one left behind.
 */
function changeable(db: Database, caller: CurrentStaffValue, targetId: string, newRole: Role | null) {
  const anotherActiveAdmin = exists(
    db
      .select({ one: sql`1` })
      .from(staffUsers)
      .where(
        and(
          eq(staffUsers.organizationId, caller.organizationId),
          eq(staffUsers.role, "ADMIN"),
          eq(staffUsers.status, "ACTIVE"),
          ne(staffUsers.id, targetId),
        ),
      ),
  );
  return and(
    eq(staffUsers.id, targetId),
    eq(staffUsers.organizationId, caller.organizationId),
    ne(staffUsers.id, caller.staffId),
    newRole === "ADMIN" ? undefined : or(ne(staffUsers.role, "ADMIN"), anotherActiveAdmin),
  );
}

const inClinic = (organizationId: string, id: string) =>
  query("findStaffInClinic", (db) =>
    db.select({ id: staffUsers.id }).from(staffUsers).where(and(eq(staffUsers.id, id), eq(staffUsers.organizationId, organizationId))).limit(1),
  ).pipe(Effect.map((rows) => rows[0] !== undefined));

/** Classifies a write that matched no row, with a read scoped to the caller's clinic. */
function refusal(caller: CurrentStaffValue, targetId: string) {
  return Effect.gen(function* () {
    if (!(yield* inClinic(caller.organizationId, targetId))) return yield* new StaffNotFound();
    if (targetId === caller.staffId) return yield* new CannotChangeSelf();
    return yield* new LastAdmin();
  });
}

export const StaffGroupLive = HttpApiBuilder.group(Api, "staff", (handlers) =>
  handlers
    .handle("invite", ({ payload }) =>
      Effect.gen(function* () {
        const { organizationId } = yield* CurrentStaff;
        const id = (yield* Crypto).uuid();
        const now = yield* (yield* Clock).nowMs;
        const invite = yield* newInviteToken;
        const rows = yield* query("inviteStaff", (db) =>
          db
            .insert(staffUsers)
            .values({
              id,
              organizationId,
              email: payload.email,
              name: payload.name,
              role: payload.role,
              status: "INVITED",
              inviteTokenHash: invite.tokenHash,
              inviteExpiry: now + INVITE_TTL_MS,
              createdAt: now,
            })
            .onConflictDoNothing({ target: staffUsers.email })
            .returning({ id: staffUsers.id }),
        );
        if (rows[0] === undefined) return yield* new EmailTaken();
        return HttpServerResponse.unsafeJson({ id, setPasswordPath: invite.setPasswordPath }, { status: 201, headers: noStore });
      }),
    )
    .handle("resend", ({ path }) =>
      Effect.gen(function* () {
        const { organizationId } = yield* CurrentStaff;
        const now = yield* (yield* Clock).nowMs;
        const invite = yield* newInviteToken;
        const rows = yield* query("resendInvite", (db) =>
          db
            .update(staffUsers)
            .set({ inviteTokenHash: invite.tokenHash, inviteExpiry: now + INVITE_TTL_MS })
            .where(and(eq(staffUsers.id, path.id), eq(staffUsers.organizationId, organizationId), eq(staffUsers.status, "INVITED")))
            .returning({ id: staffUsers.id }),
        );
        if (rows[0] !== undefined) return HttpServerResponse.unsafeJson({ setPasswordPath: invite.setPasswordPath }, { headers: noStore });
        if (!(yield* inClinic(organizationId, path.id))) return yield* new StaffNotFound();
        return yield* new StaffAlreadyActive();
      }),
    )
    .handle("changeRole", ({ path, payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentStaff;
        const rows = yield* query("changeStaffRole", (db) =>
          db.update(staffUsers).set({ role: payload.role }).where(changeable(db, caller, path.id, payload.role)).returning({ id: staffUsers.id }),
        );
        if (rows[0] === undefined) return yield* refusal(caller, path.id);
      }),
    )
    .handle("remove", ({ path }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentStaff;
        const auditId = (yield* Crypto).uuid();
        const now = yield* (yield* Clock).nowMs;
        // The same predicate guards all three statements, so a refusal leaves no audit row and no deleted sessions.
        const [, , removed] = yield* query("removeStaff", (db) =>
          db.batch([
            db.delete(sessions).where(inArray(sessions.staffUserId, db.select({ id: staffUsers.id }).from(staffUsers).where(changeable(db, caller, path.id, null)))),
            db.insert(auditLogs).select(
              db
                .select({
                  id: sql<string>`${auditId}`.as("id"),
                  organizationId: staffUsers.organizationId,
                  actor: sql<string>`${caller.staffId}`.as("actor"),
                  action: sql<string>`'staff.remove'`.as("action"),
                  entity: staffUsers.id,
                  beforeJson: sql<string>`json_object('id', ${staffUsers.id}, 'organizationId', ${staffUsers.organizationId}, 'email', ${staffUsers.email}, 'name', ${staffUsers.name}, 'role', ${staffUsers.role}, 'status', ${staffUsers.status}, 'inviteExpiry', ${staffUsers.inviteExpiry}, 'lastSignIn', ${staffUsers.lastSignIn}, 'createdAt', ${staffUsers.createdAt})`.as("before_json"),
                  afterJson: sql<string | null>`null`.as("after_json"),
                  at: sql<number>`${now}`.as("at"),
                })
                .from(staffUsers)
                .where(changeable(db, caller, path.id, null)),
            ),
            db.delete(staffUsers).where(changeable(db, caller, path.id, null)).returning({ id: staffUsers.id }),
          ]),
        );
        if (removed[0] === undefined) return yield* refusal(caller, path.id);
      }),
    )
    .handle("list", () =>
      Effect.gen(function* () {
        const { organizationId } = yield* CurrentStaff;
        return yield* query("listStaff", (db) =>
          db
            .select({ id: staffUsers.id, email: staffUsers.email, name: staffUsers.name, role: staffUsers.role, status: staffUsers.status, lastSignIn: staffUsers.lastSignIn, createdAt: staffUsers.createdAt })
            .from(staffUsers)
            .where(eq(staffUsers.organizationId, organizationId)),
        );
      }),
    ),
);

const usableInvite = (tokenHash: string, now: number) =>
  and(eq(staffUsers.inviteTokenHash, tokenHash), eq(staffUsers.status, "INVITED"), gt(staffUsers.inviteExpiry, now));

export const InvitesGroupLive = HttpApiBuilder.group(Api, "invites", (handlers) =>
  handlers.handle("setPassword", ({ payload }) =>
    Effect.gen(function* () {
      const crypto = yield* Crypto;
      const clock = yield* Clock;
      const tokenHash = yield* crypto.sha256Hex(payload.token);
      const checkedAt = yield* clock.nowMs;
      const candidate = yield* query("findInvite", (db) =>
        db.select({ id: staffUsers.id }).from(staffUsers).where(usableInvite(tokenHash, checkedAt)).limit(1),
      );
      // Refuse before the expensive derive, so unauthenticated callers cannot make the worker burn CPU.
      if (candidate[0] === undefined) return yield* new InvalidInviteToken();
      const passwordHash = yield* hashPassword(Redacted.value(payload.password));
      const now = yield* clock.nowMs;
      // The derive took time, so this conditional write decides: it re-checks the token, status and expiry.
      const rows = yield* query("setPassword", (db) =>
        db
          .update(staffUsers)
          .set({ passwordHash, status: "ACTIVE", inviteTokenHash: null, inviteExpiry: null })
          .where(usableInvite(tokenHash, now))
          .returning({ id: staffUsers.id }),
      );
      if (rows[0] === undefined) return yield* new InvalidInviteToken();
    }),
  ),
);

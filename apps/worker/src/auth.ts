import { HttpApiBuilder, HttpServerRequest } from "@effect/platform";
import { and, eq, gt } from "drizzle-orm";
import { Duration, Effect, Layer, Option, Redacted } from "effect";
import { organizations, sessions, staffUsers } from "@25pmm/db/schema";
import { AdminAuthentication, Api, Authentication, BootstrapAuthentication, SESSION_COOKIE, sessionSecurity, CurrentStaff, type CurrentStaffValue } from "./api.ts";
import { encodeBase64Url } from "./base64url.ts";
import { DatabaseUnavailable, Forbidden, Unauthorized } from "./errors.ts";
import { parsePasswordHash, secretsEqual, spendDummyDerive, verifyPassword } from "./password.ts";
import { Clock, Config, Crypto, Db } from "./services.ts";

const SESSION_TOKEN_BYTES = 32;

export function query<A>(operation: string, run: (db: Effect.Effect.Success<typeof Db>) => Promise<A>) {
  return Effect.gen(function* () {
    const db = yield* Db;
    return yield* Effect.tryPromise({ try: () => run(db), catch: () => new DatabaseUnavailable() });
  }).pipe(
    // The driver error is dropped on purpose: it can carry bound values such as hashes.
    Effect.tapError(() => Effect.logError("database query failed").pipe(Effect.annotateLogs({ operation }))),
  );
}

const hashToken = (token: string) =>
  Effect.gen(function* () {
    const crypto = yield* Crypto;
    return yield* crypto.sha256Hex(token);
  });

function findStaffByEmail(email: string) {
  return query("findStaffByEmail", (db) =>
    db.select().from(staffUsers).where(eq(staffUsers.email, email)).limit(1),
  ).pipe(Effect.map((rows) => Option.fromNullable(rows[0])));
}

// One batch so a session never exists without the matching last sign-in time.
function startSession(staffUserId: string, now: number) {
  return Effect.gen(function* () {
    const crypto = yield* Crypto;
    const config = yield* Config;
    const token = encodeBase64Url(crypto.randomBytes(SESSION_TOKEN_BYTES));
    const sessionIdHash = yield* hashToken(token);
    yield* query("startSession", (db) =>
      db.batch([
        db.insert(sessions).values({ id: crypto.uuid(), staffUserId, sessionIdHash, expiresAt: now + config.sessionTtlMs }),
        db.update(staffUsers).set({ lastSignIn: now }).where(eq(staffUsers.id, staffUserId)),
      ]),
    );
    return token;
  });
}

export function signIn(email: string, password: Redacted.Redacted<string>) {
  return Effect.gen(function* () {
    const plain = Redacted.value(password);
    const staff = yield* findStaffByEmail(email);
    if (Option.isNone(staff) || staff.value.status !== "ACTIVE" || staff.value.passwordHash === null) {
      yield* spendDummyDerive(plain);
      return yield* new Unauthorized();
    }
    const stored = parsePasswordHash(staff.value.passwordHash);
    if (Option.isNone(stored)) {
      yield* Effect.logError("stored password hash is malformed").pipe(Effect.annotateLogs({ staffId: staff.value.id }));
      return yield* Effect.die(new Error("stored password hash is malformed"));
    }
    if (!(yield* verifyPassword(plain, stored.value))) return yield* new Unauthorized();
    const now = yield* (yield* Clock).nowMs;
    return yield* startSession(staff.value.id, now);
  });
}

export function findStaffBySession(token: string) {
  return Effect.gen(function* () {
    if (token === "") return yield* new Unauthorized();
    const sessionIdHash = yield* hashToken(token);
    const now = yield* (yield* Clock).nowMs;
    const rows = yield* query("findStaffBySession", (db) =>
      db
        .select({
          staffId: staffUsers.id,
          organizationId: staffUsers.organizationId,
          staffName: staffUsers.name,
          role: staffUsers.role,
          clinicName: organizations.name,
          timezone: organizations.timezone,
        })
        .from(sessions)
        .innerJoin(staffUsers, eq(sessions.staffUserId, staffUsers.id))
        .innerJoin(organizations, eq(staffUsers.organizationId, organizations.id))
        .where(and(eq(sessions.sessionIdHash, sessionIdHash), gt(sessions.expiresAt, now), eq(staffUsers.status, "ACTIVE")))
        .limit(1),
    );
    const staff: CurrentStaffValue | undefined = rows[0];
    if (staff === undefined) return yield* new Unauthorized();
    return staff;
  });
}

function endSession(token: string) {
  return Effect.gen(function* () {
    const sessionIdHash = yield* hashToken(token);
    yield* query("endSession", (db) => db.delete(sessions).where(eq(sessions.sessionIdHash, sessionIdHash)));
  });
}

const cookieAttributes = { path: "/", sameSite: "lax" } as const;

export const AuthenticationLive = Layer.effect(
  Authentication,
  Effect.gen(function* () {
    const context = yield* Effect.context<Db | Crypto | Clock>();
    return Authentication.of({
      session: (token) => findStaffBySession(Redacted.value(token)).pipe(Effect.provide(context)),
    });
  }),
);

export const AdminAuthenticationLive = Layer.effect(
  AdminAuthentication,
  Effect.gen(function* () {
    const context = yield* Effect.context<Db | Crypto | Clock>();
    return AdminAuthentication.of({
      session: (token) =>
        findStaffBySession(Redacted.value(token)).pipe(
          Effect.filterOrFail((staff) => staff.role === "ADMIN", () => new Forbidden()),
          Effect.provide(context),
        ),
    });
  }),
);

export const BootstrapAuthenticationLive = Layer.effect(
  BootstrapAuthentication,
  Effect.gen(function* () {
    const context = yield* Effect.context<Config | Crypto>();
    return BootstrapAuthentication.of({
      bearer: () =>
        Effect.gen(function* () {
          const expected = (yield* Config).bootstrapToken;
          const request = yield* HttpServerRequest.HttpServerRequest;
          const matches = yield* secretsEqual(request.headers["authorization"] ?? "", `Bearer ${expected}`);
          if (expected === "" || !matches) return yield* new Unauthorized();
        }).pipe(Effect.provide(context)),
    });
  }),
);

export const AuthGroupLive = HttpApiBuilder.group(Api, "auth", (handlers) =>
  handlers
    .handle("signIn", ({ payload }) =>
      Effect.gen(function* () {
        const token = yield* signIn(payload.email, payload.password);
        yield* HttpApiBuilder.securitySetCookie(sessionSecurity, token, {
          ...cookieAttributes,
          maxAge: Duration.millis((yield* Config).sessionTtlMs),
        });
      }),
    )
    .handle("logout", () =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const token = request.cookies[SESSION_COOKIE];
        if (token !== undefined) yield* endSession(token);
        yield* HttpApiBuilder.securitySetCookie(sessionSecurity, "", { ...cookieAttributes, maxAge: Duration.zero });
      }),
    )
    .handle("me", () =>
      Effect.gen(function* () {
        const { clinicName, staffName, role, staffId, timezone } = yield* CurrentStaff;
        return { clinicName, staffName, role, staffId, timezone };
      }),
    ),
);

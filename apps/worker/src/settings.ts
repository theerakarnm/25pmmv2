import { HttpApiBuilder, HttpServerRequest, HttpServerResponse } from "@effect/platform";
import { and, eq, ne, notExists, sql } from "drizzle-orm";
import { Effect, Option, Redacted } from "effect";
import { organizations } from "@25pmm/db/schema";
import { Api, CurrentStaff } from "./api.ts";
import { query } from "./auth.ts";
import { ChannelIdTaken } from "./errors.ts";
import { Clock, Config, Crypto, LineClient } from "./services.ts";

const KEY_VERSION = 1;

type ChannelColumn = "line_channel_secret" | "line_channel_token";

/** Binds a ciphertext to its column, clinic and key version, so it fails to open anywhere else. */
const aad = (column: ChannelColumn, organizationId: string, keyVersion: number) => `25pmm:${column}:${organizationId}:v${keyVersion}`;

export const encryptionKey = Effect.gen(function* () {
  const { encryptionKey } = yield* Config;
  if (Option.isSome(encryptionKey)) return encryptionKey.value;
  yield* Effect.logError("ENCRYPTION_KEY is missing or malformed");
  return yield* Effect.die(new Error("ENCRYPTION_KEY is missing or malformed"));
});

/** Dies, never fails: a ciphertext that does not open means the key or the row is broken, not that the caller erred. */
export function decryptChannel(column: ChannelColumn, organizationId: string, keyVersion: number, stored: string) {
  return Effect.gen(function* () {
    const crypto = yield* Crypto;
    const key = yield* encryptionKey;
    const opened = yield* crypto.decrypt(key, stored, aad(column, organizationId, keyVersion));
    if (Option.isSome(opened)) return opened.value;
    yield* Effect.logError(`stored ${column} failed to decrypt`).pipe(Effect.annotateLogs({ organizationId }));
    return yield* Effect.die(new Error(`stored ${column} failed to decrypt`));
  });
}

function encryptChannel(organizationId: string, secret: Redacted.Redacted<string>, token: Redacted.Redacted<string>) {
  return Effect.gen(function* () {
    const crypto = yield* Crypto;
    const key = yield* encryptionKey;
    return {
      lineChannelSecret: yield* crypto.encrypt(key, Redacted.value(secret), aad("line_channel_secret", organizationId, KEY_VERSION)),
      lineChannelToken: yield* crypto.encrypt(key, Redacted.value(token), aad("line_channel_token", organizationId, KEY_VERSION)),
      keyVersion: KEY_VERSION,
    };
  });
}

type OrganizationRow = typeof organizations.$inferSelect;

const settingsView = (row: OrganizationRow) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    return {
      name: row.name,
      timezone: row.timezone,
      lineChannelId: row.lineChannelId,
      lineBasicId: row.lineBasicId,
      lineTokenRejected: row.lineTokenRejected !== 0,
      webhookUrl: new URL("/line/webhook", request.originalUrl).toString(),
    };
  });

const requireRow = (rows: readonly OrganizationRow[]) =>
  rows[0] === undefined ? Effect.die(new Error("organization row is missing")) : Effect.succeed(rows[0]);

export const OrganizationsGroupLive = HttpApiBuilder.group(Api, "organizations", (handlers) =>
  handlers.handle("create", ({ payload }) =>
    Effect.gen(function* () {
      const crypto = yield* Crypto;
      const now = yield* (yield* Clock).nowMs;
      const id = crypto.uuid();
      const encrypted = yield* encryptChannel(id, payload.lineChannelSecret, payload.lineChannelToken);
      const rows = yield* query("createOrganization", (db) =>
        db
          .insert(organizations)
          .values({ id, name: payload.name, lineChannelId: payload.lineChannelId, timezone: payload.timezone, createdAt: now, ...encrypted })
          .onConflictDoNothing({ target: organizations.lineChannelId })
          .returning({ id: organizations.id }),
      );
      if (rows[0] === undefined) return yield* new ChannelIdTaken();
      return { id };
    }),
  ),
);

export const SettingsGroupLive = HttpApiBuilder.group(Api, "settings", (handlers) =>
  handlers
    .handle("get", () =>
      Effect.gen(function* () {
        const { organizationId } = yield* CurrentStaff;
        const rows = yield* query("getSettings", (db) => db.select().from(organizations).where(eq(organizations.id, organizationId)).limit(1));
        return yield* settingsView(yield* requireRow(rows));
      }),
    )
    .handle("revealSecret", () =>
      Effect.gen(function* () {
        const { organizationId } = yield* CurrentStaff;
        const rows = yield* query("revealSecret", (db) =>
          db
            .select({ secret: organizations.lineChannelSecret, keyVersion: organizations.keyVersion })
            .from(organizations)
            .where(eq(organizations.id, organizationId))
            .limit(1),
        );
        const stored = rows[0];
        if (stored === undefined) return yield* Effect.die(new Error("organization row is missing"));
        const channelSecret = yield* decryptChannel("line_channel_secret", organizationId, stored.keyVersion, stored.secret);
        return HttpServerResponse.unsafeJson({ channelSecret }, { headers: { "cache-control": "no-store" } });
      }),
    )
    .handle("update", ({ payload }) =>
      Effect.gen(function* () {
        const { organizationId } = yield* CurrentStaff;
        const changes = {
          ...(payload.name === undefined ? {} : { name: payload.name }),
          ...(payload.timezone === undefined ? {} : { timezone: payload.timezone }),
        };
        const rows = yield* query("updateSettings", (db) =>
          db.update(organizations).set(changes).where(eq(organizations.id, organizationId)).returning(),
        );
        return yield* settingsView(yield* requireRow(rows));
      }),
    )
    .handle("replaceLine", ({ payload }) =>
      Effect.gen(function* () {
        const { organizationId } = yield* CurrentStaff;
        const encrypted = yield* encryptChannel(organizationId, payload.lineChannelSecret, payload.lineChannelToken);
        const check = yield* (yield* LineClient).verifyToken(payload.lineChannelToken);
        // One statement, so no other clinic can take the channel id between a check and the write.
        const rows = yield* query("replaceLine", (db) =>
          db
            .update(organizations)
            .set({
              lineChannelId: payload.lineChannelId,
              ...encrypted,
              lineBasicId: check._tag === "Accepted" ? check.basicId : null,
              lineBotUserId: check._tag === "Accepted" ? check.botUserId : null,
              lineTokenRejected: check._tag === "Accepted" ? 0 : 1,
            })
            .where(
              and(
                eq(organizations.id, organizationId),
                notExists(
                  db
                    .select({ one: sql`1` })
                    .from(organizations)
                    .where(and(eq(organizations.lineChannelId, payload.lineChannelId), ne(organizations.id, organizationId))),
                ),
                check._tag === "Accepted"
                  ? notExists(
                      db
                        .select({ one: sql`1` })
                        .from(organizations)
                        .where(and(eq(organizations.lineBotUserId, check.botUserId), ne(organizations.id, organizationId))),
                    )
                  : undefined,
              ),
            )
            .returning(),
        );
        if (rows[0] === undefined) return yield* new ChannelIdTaken();
        return yield* settingsView(rows[0]);
      }),
    ),
);

import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import { Context, Effect, Layer, Option, type Redacted } from "effect";
import * as schema from "@25pmm/db/schema";
import { decodeBase64Url, encodeBase64Url } from "./base64url.ts";
import type { LineUnavailable } from "./errors.ts";

declare global {
  // Secrets are absent from the generated Env type, so they are declared here by name only.
  interface Env {
    readonly ENCRYPTION_KEY?: string;
    readonly SUPERADMIN_BOOTSTRAP_TOKEN?: string;
  }
}

export class Db extends Context.Tag("25pmm/Db")<Db, DrizzleD1Database<typeof schema>>() {}

export const DbLive = (d1: D1Database) => Layer.succeed(Db, drizzle(d1, { schema }));

export class Clock extends Context.Tag("25pmm/Clock")<Clock, { readonly nowMs: Effect.Effect<number> }>() {}

export const ClockLive = Layer.succeed(Clock, { nowMs: Effect.sync(() => Date.now()) });

export class Config extends Context.Tag("25pmm/Config")<
  Config,
  {
    readonly sessionTtlMs: number;
    /** None when ENCRYPTION_KEY is unset or malformed, so only routes that encrypt fail. */
    readonly encryptionKey: Option.Option<Uint8Array>;
    /** Empty when unset; the bootstrap middleware refuses every request then. */
    readonly bootstrapToken: string;
  }
>() {}

const ENCRYPTION_KEY_BASE64 = /^[A-Za-z0-9+/]{43}=$/;

/** ENCRYPTION_KEY is the standard base64 of exactly 32 random bytes. */
function parseEncryptionKey(value: string | undefined): Option.Option<Uint8Array> {
  if (value === undefined || !ENCRYPTION_KEY_BASE64.test(value)) return Option.none();
  return Option.some(Uint8Array.from(atob(value), (char) => char.charCodeAt(0)));
}

export const ConfigLive = (env: Env) =>
  Layer.succeed(Config, {
    sessionTtlMs: 7 * 24 * 60 * 60 * 1000,
    encryptionKey: parseEncryptionKey(env.ENCRYPTION_KEY),
    bootstrapToken: env.SUPERADMIN_BOOTSTRAP_TOKEN ?? "",
  });

export class Crypto extends Context.Tag("25pmm/Crypto")<
  Crypto,
  {
    readonly randomBytes: (length: number) => Uint8Array;
    readonly uuid: () => string;
    readonly sha256Hex: (value: string) => Effect.Effect<string>;
    readonly pbkdf2Sha256: (password: string, salt: Uint8Array, iterations: number, byteLength: number) => Effect.Effect<Uint8Array>;
    readonly encrypt: (key: Uint8Array, plaintext: string, aad: string) => Effect.Effect<string>;
    readonly decrypt: (key: Uint8Array, stored: string, aad: string) => Effect.Effect<Option.Option<string>>;
  }
>() {}

const IV_BYTES = 12;
const TAG_BYTES = 16;

const importAesKey = (key: Uint8Array) => crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt", "decrypt"]);

const toHex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

export const CryptoLive = Layer.succeed(Crypto, {
  randomBytes: (length) => crypto.getRandomValues(new Uint8Array(length)),
  uuid: () => crypto.randomUUID(),
  sha256Hex: (value) =>
    Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))).pipe(
      Effect.map((digest) => toHex(new Uint8Array(digest))),
    ),
  pbkdf2Sha256: (password, salt, iterations, byteLength) =>
    Effect.promise(async () => {
      const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
      const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, byteLength * 8);
      return new Uint8Array(bits);
    }),
  // Stored form: base64url(iv || ciphertext || tag), AES-256-GCM, AAD "25pmm:<column>:<orgId>:v<keyVersion>".
  // A later migration script must write the same form with the same key encoding.
  encrypt: (key, plaintext, aad) =>
    Effect.promise(async () => {
      const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
      const sealed = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(aad) },
        await importAesKey(key),
        new TextEncoder().encode(plaintext),
      );
      return encodeBase64Url(Uint8Array.from([...iv, ...new Uint8Array(sealed)]));
    }),
  decrypt: (key, stored, aad) =>
    Effect.promise(async () => {
      const bytes = decodeBase64Url(stored);
      if (Option.isNone(bytes) || bytes.value.length < IV_BYTES + TAG_BYTES) return Option.none();
      try {
        const opened = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: bytes.value.slice(0, IV_BYTES), additionalData: new TextEncoder().encode(aad) },
          await importAesKey(key),
          bytes.value.slice(IV_BYTES),
        );
        return Option.some(new TextDecoder().decode(opened));
      } catch {
        // WebCrypto reports every authentication failure as one opaque error.
        return Option.none();
      }
    }),
});

export class Bucket extends Context.Tag("25pmm/Bucket")<
  Bucket,
  { readonly put: (key: string, body: ArrayBuffer) => Effect.Effect<void> }
>() {}

export const BucketUnwired = Layer.succeed(Bucket, {
  put: () => Effect.die(new Error("Bucket is not wired yet")),
});

export class DispatchQueue extends Context.Tag("25pmm/DispatchQueue")<
  DispatchQueue,
  { readonly sendBatch: (jobIds: readonly string[]) => Effect.Effect<void> }
>() {}

export const DispatchQueueUnwired = Layer.succeed(DispatchQueue, {
  sendBatch: () => Effect.die(new Error("DispatchQueue is not wired yet")),
});

/** Rejected means LINE answered and refused the token; an unreachable LINE is the LineUnavailable failure. */
export type CredentialCheck = { readonly _tag: "Accepted"; readonly basicId: string } | { readonly _tag: "Rejected" };

export class LineClient extends Context.Tag("25pmm/LineClient")<
  LineClient,
  {
    readonly push: (jobId: string) => Effect.Effect<void>;
    readonly verifyToken: (token: Redacted.Redacted<string>) => Effect.Effect<CredentialCheck, LineUnavailable>;
  }
>() {}

export const LineClientUnwired = Layer.succeed(LineClient, {
  push: () => Effect.die(new Error("LineClient is not wired yet")),
  verifyToken: () => Effect.die(new Error("LineClient is not wired yet")),
});

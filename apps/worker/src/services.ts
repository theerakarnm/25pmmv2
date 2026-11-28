import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import { Context, Effect, Layer } from "effect";
import * as schema from "@25pmm/db/schema";

export class Db extends Context.Tag("25pmm/Db")<Db, DrizzleD1Database<typeof schema>>() {}

export const DbLive = (d1: D1Database) => Layer.succeed(Db, drizzle(d1, { schema }));

export class Clock extends Context.Tag("25pmm/Clock")<Clock, { readonly nowMs: Effect.Effect<number> }>() {}

export const ClockLive = Layer.succeed(Clock, { nowMs: Effect.sync(() => Date.now()) });

export class Config extends Context.Tag("25pmm/Config")<Config, { readonly sessionTtlMs: number }>() {}

export const ConfigLive = Layer.succeed(Config, { sessionTtlMs: 7 * 24 * 60 * 60 * 1000 });

export class Crypto extends Context.Tag("25pmm/Crypto")<
  Crypto,
  {
    readonly randomBytes: (length: number) => Uint8Array;
    readonly uuid: () => string;
    readonly sha256Hex: (value: string) => Effect.Effect<string>;
    readonly pbkdf2Sha256: (password: string, salt: Uint8Array, iterations: number, byteLength: number) => Effect.Effect<Uint8Array>;
  }
>() {}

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

export class LineClient extends Context.Tag("25pmm/LineClient")<
  LineClient,
  { readonly push: (jobId: string) => Effect.Effect<void> }
>() {}

export const LineClientUnwired = Layer.succeed(LineClient, {
  push: () => Effect.die(new Error("LineClient is not wired yet")),
});

import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import { Context, Data, Effect, Layer, Option, Redacted, Schema } from "effect";
import type { EventMessage } from "./api.ts";
import * as schema from "@25pmm/db/schema";
import { decodeBase64Url, encodeBase64Url } from "./base64url.ts";
import { LineUnavailable, QueueUnavailable } from "./errors.ts";

declare global {
  // Secrets are absent from the generated Env type, so they are declared here by name only.
  interface Env {
    readonly ENCRYPTION_KEY?: string;
    readonly SUPERADMIN_BOOTSTRAP_TOKEN?: string;
    /** Not a secret: the bare https origin of this Worker, used to build the media links sent to LINE. */
    readonly MEDIA_BASE_URL?: string;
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
    /** None when MEDIA_BASE_URL is unset or not a bare https origin; stored without a trailing slash. */
    readonly mediaBaseUrl: Option.Option<string>;
  }
>() {}

const ENCRYPTION_KEY_BASE64 = /^[A-Za-z0-9+/]{43}=$/;

/** ENCRYPTION_KEY is the standard base64 of exactly 32 random bytes. */
function parseEncryptionKey(value: string | undefined): Option.Option<Uint8Array> {
  if (value === undefined || !ENCRYPTION_KEY_BASE64.test(value)) return Option.none();
  return Option.some(Uint8Array.from(atob(value), (char) => char.charCodeAt(0)));
}

function parseMediaBaseUrl(value: string | undefined): Option.Option<string> {
  if (value === undefined || /[?#]/.test(value) || !URL.canParse(value)) return Option.none();
  const url = new URL(value);
  const bare = url.protocol === "https:" && url.pathname === "/" && url.username === "" && url.password === "";
  return bare ? Option.some(url.origin) : Option.none();
}

export const ConfigLive = (env: Env) =>
  Layer.succeed(Config, {
    sessionTtlMs: 7 * 24 * 60 * 60 * 1000,
    encryptionKey: parseEncryptionKey(env.ENCRYPTION_KEY),
    bootstrapToken: env.SUPERADMIN_BOOTSTRAP_TOKEN ?? "",
    mediaBaseUrl: parseMediaBaseUrl(env.MEDIA_BASE_URL),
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
    /** False for a wrong signature and for text that is not a base64 SHA-256 digest. */
    readonly hmacSha256Verify: (secret: string, signatureBase64: string, body: ArrayBuffer) => Effect.Effect<boolean>;
    readonly hmacSha256: (key: Uint8Array, text: string) => Effect.Effect<Uint8Array>;
    /** Constant time. */
    readonly hmacSha256Check: (key: Uint8Array, signature: Uint8Array, text: string) => Effect.Effect<boolean>;
  }
>() {}

const IV_BYTES = 12;
const TAG_BYTES = 16;

const importAesKey = (key: Uint8Array) => crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt", "decrypt"]);

const importHmacKey = (key: Uint8Array, usage: "sign" | "verify") => crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, [usage]);

const BASE64_SHA256_DIGEST = /^[A-Za-z0-9+/]{43}=$/;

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
  hmacSha256Verify: (secret, signatureBase64, body) =>
    Effect.promise(async () => {
      if (!BASE64_SHA256_DIGEST.test(signatureBase64)) return false;
      const signature = Uint8Array.from(atob(signatureBase64), (char) => char.charCodeAt(0));
      const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
      return crypto.subtle.verify("HMAC", key, signature, body);
    }),
  hmacSha256: (key, text) => Effect.promise(async () => new Uint8Array(await crypto.subtle.sign("HMAC", await importHmacKey(key, "sign"), new TextEncoder().encode(text)))),
  hmacSha256Check: (key, signature, text) =>
    Effect.promise(async () => crypto.subtle.verify("HMAC", await importHmacKey(key, "verify"), signature, new TextEncoder().encode(text))),
});

export type ByteRange = { readonly offset: number; readonly length: number };

/** length_mismatch: the body did not match its declared size. unavailable: any other storage failure. */
export class BucketFailure extends Data.TaggedError("BucketFailure")<{ readonly reason: "length_mismatch" | "unavailable" }> {}

export class Bucket extends Context.Tag("25pmm/Bucket")<
  Bucket,
  {
    readonly put: (key: string, body: ReadableStream<Uint8Array>, size: number, contentType: string) => Effect.Effect<void, BucketFailure>;
    /** None when the object does not exist. */
    readonly head: (key: string) => Effect.Effect<Option.Option<number>, BucketFailure>;
    /** None when the object does not exist; a range reads only those bytes. */
    readonly get: (key: string, range?: ByteRange) => Effect.Effect<Option.Option<ReadableStream<Uint8Array>>, BucketFailure>;
  }
>() {}

/** R2 only takes a stream of known length, so the body goes through a FixedLengthStream. */
async function putFixedLength(bucket: R2Bucket, key: string, body: ReadableStream<Uint8Array>, size: number, contentType: string): Promise<void> {
  let sourceEnded = false;
  let received = 0;
  const counted = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.byteLength;
      controller.enqueue(chunk);
    },
    flush() {
      sourceEnded = true;
    },
  });
  const fixed = new FixedLengthStream(size);
  const piped = body.pipeThrough(counted).pipeTo(fixed.writable);
  try {
    await Promise.all([bucket.put(key, fixed.readable, { httpMetadata: { contentType } }), piped]);
  } catch (error) {
    // A source that failed midway is a transport problem; only a cleanly ended body of the wrong size is a mismatch.
    if (sourceEnded && received !== size) throw new BucketFailure({ reason: "length_mismatch" });
    throw error;
  }
}

export const BucketLive = (bucket: R2Bucket) =>
  Layer.succeed(Bucket, {
    put: (key, body, size, contentType) =>
      Effect.tryPromise({
        try: () => putFixedLength(bucket, key, body, size, contentType),
        catch: (error) => (error instanceof BucketFailure ? error : new BucketFailure({ reason: "unavailable" })),
      }),
    head: (key) =>
      Effect.tryPromise({
        try: async () => Option.fromNullable((await bucket.head(key))?.size),
        catch: () => new BucketFailure({ reason: "unavailable" }),
      }),
    get: (key, range) =>
      Effect.tryPromise({
        try: async () => Option.fromNullable((await bucket.get(key, range === undefined ? undefined : { range }))?.body),
        catch: () => new BucketFailure({ reason: "unavailable" }),
      }),
  });

export type DispatchMessage = { readonly jobId: string; readonly delaySeconds: number };

export class DispatchQueue extends Context.Tag("25pmm/DispatchQueue")<
  DispatchQueue,
  { readonly sendBatch: (messages: readonly DispatchMessage[]) => Effect.Effect<void, QueueUnavailable> }
>() {}

export const DispatchQueueLive = (queue: Queue) =>
  Layer.succeed(DispatchQueue, {
    sendBatch: (messages) =>
      Effect.tryPromise({
        try: () => queue.sendBatch(messages.map(({ jobId, delaySeconds }) => ({ body: { jobId }, delaySeconds }))),
        catch: () => new QueueUnavailable(),
      }),
  });

export class EventsQueue extends Context.Tag("25pmm/EventsQueue")<
  EventsQueue,
  { readonly sendBatch: (messages: readonly EventMessage[]) => Effect.Effect<void, QueueUnavailable> }
>() {}

export const EventsQueueLive = (queue: Queue) =>
  Layer.succeed(EventsQueue, {
    sendBatch: (messages) =>
      Effect.tryPromise({ try: () => queue.sendBatch(messages.map((body) => ({ body }))), catch: () => new QueueUnavailable() }),
  });

/** Rejected means LINE answered and refused the token; an unreachable LINE is the LineUnavailable failure. */
export type CredentialCheck =
  | { readonly _tag: "Accepted"; readonly basicId: string; readonly botUserId: string }
  | { readonly _tag: "Rejected" };

export type LineProfile = { readonly displayName: string; readonly pictureUrl: string | null };

/** What goes to LINE: IMAGE and VIDEO values are https URLs by now, never R2 keys. */
export type PushMessage = {
  readonly messageType: "TEXT" | "IMAGE" | "VIDEO" | "FLEX";
  readonly content: string;
  readonly previewUrl: string | null;
  readonly altText: string | null;
};

export type PushRequest = {
  readonly token: Redacted.Redacted<string>;
  readonly lineUserId: string;
  /** The job id: LINE answers 409 to a key it already accepted. */
  readonly retryKey: string;
  readonly message: PushMessage;
};

/** Rejected is a refusal that retrying cannot fix; Retryable carries a short reason safe to store. */
export type PushOutcome =
  | { readonly _tag: "Accepted" }
  | { readonly _tag: "Rejected"; readonly status: number }
  | { readonly _tag: "Retryable"; readonly reason: string };

/** None only for FLEX content that is not valid JSON. */
export function toLineMessage(message: PushMessage): Option.Option<Record<string, unknown>> {
  switch (message.messageType) {
    case "TEXT":
      return Option.some({ type: "text", text: message.content });
    case "IMAGE":
      return Option.some({ type: "image", originalContentUrl: message.content, previewImageUrl: message.previewUrl ?? message.content });
    case "VIDEO":
      return Option.some({ type: "video", originalContentUrl: message.content, previewImageUrl: message.previewUrl });
    case "FLEX":
      try {
        return Option.some({ type: "flex", altText: message.altText, contents: JSON.parse(message.content) });
      } catch {
        return Option.none();
      }
  }
}

const LINE_PUSH_URL = "https://api.line.me/v2/bot/message/push";
const LINE_PUSH_TIMEOUT_MS = 10_000;

function classifyPush(status: number): PushOutcome {
  if (status >= 200 && status < 300) return { _tag: "Accepted" };
  if (status === 429 || status >= 500) return { _tag: "Retryable", reason: `line ${status}` };
  return { _tag: "Rejected", status };
}

/** The narrow shape of fetch push needs, so tests pass a plain function. */
export type FetchLine = (url: string, init: RequestInit) => Promise<Response>;

const push = (fetchLine: FetchLine) => (request: PushRequest) =>
  Effect.gen(function* () {
    const line = toLineMessage(request.message);
    if (Option.isNone(line)) return yield* Effect.die(new Error("push called with an unreadable FLEX message"));
    const response = yield* Effect.tryPromise(() =>
      fetchLine(LINE_PUSH_URL, {
        method: "POST",
        headers: { authorization: `Bearer ${Redacted.value(request.token)}`, "content-type": "application/json", "x-line-retry-key": request.retryKey },
        body: JSON.stringify({ to: request.lineUserId, messages: [line.value] }),
        signal: AbortSignal.timeout(LINE_PUSH_TIMEOUT_MS),
      }),
    ).pipe(Effect.option);
    return Option.match(response, {
      onNone: (): PushOutcome => ({ _tag: "Retryable", reason: "line unreachable" }),
      onSome: (received) => classifyPush(received.status),
    });
  });

export class LineClient extends Context.Tag("25pmm/LineClient")<
  LineClient,
  {
    readonly push: (request: PushRequest) => Effect.Effect<PushOutcome>;
    readonly verifyToken: (token: Redacted.Redacted<string>) => Effect.Effect<CredentialCheck, LineUnavailable>;
    /** None means LINE refused: the user is unknown or blocked, or the token was rejected. */
    readonly getProfile: (token: Redacted.Redacted<string>, lineUserId: string) => Effect.Effect<Option.Option<LineProfile>, LineUnavailable>;
  }
>() {}

const LINE_BOT_INFO_URL = "https://api.line.me/v2/bot/info";
const LINE_PROFILE_URL = "https://api.line.me/v2/bot/profile/";

const BotInfoBody = Schema.Struct({ basicId: Schema.String, userId: Schema.String });
const ProfileBody = Schema.Struct({ displayName: Schema.String, pictureUrl: Schema.optional(Schema.String) });

const lineGet = (fetchLine: FetchLine, url: string, token: Redacted.Redacted<string>) =>
  Effect.tryPromise({
    try: () => fetchLine(url, { method: "GET", headers: { authorization: `Bearer ${Redacted.value(token)}` }, signal: AbortSignal.timeout(LINE_PUSH_TIMEOUT_MS) }),
    catch: () => new LineUnavailable(),
  });

const readBody = <A, I>(schema: Schema.Schema<A, I>, response: Response) =>
  Effect.tryPromise(() => response.json()).pipe(
    Effect.flatMap(Schema.decodeUnknown(schema)),
    Effect.mapError(() => new LineUnavailable()),
  );

const verifyToken = (fetchLine: FetchLine) => (token: Redacted.Redacted<string>): Effect.Effect<CredentialCheck, LineUnavailable> =>
  Effect.gen(function* () {
    const response = yield* lineGet(fetchLine, LINE_BOT_INFO_URL, token);
    if (response.status === 401) return { _tag: "Rejected" };
    if (response.status !== 200) return yield* new LineUnavailable();
    const body = yield* readBody(BotInfoBody, response);
    return { _tag: "Accepted", basicId: body.basicId, botUserId: body.userId };
  });

const getProfile = (fetchLine: FetchLine) => (token: Redacted.Redacted<string>, lineUserId: string): Effect.Effect<Option.Option<LineProfile>, LineUnavailable> =>
  Effect.gen(function* () {
    const response = yield* lineGet(fetchLine, `${LINE_PROFILE_URL}${encodeURIComponent(lineUserId)}`, token);
    if (response.status === 429 || response.status >= 500) return yield* new LineUnavailable();
    if (response.status < 200 || response.status >= 300) return Option.none();
    const body = yield* readBody(ProfileBody, response);
    return Option.some({ displayName: body.displayName, pictureUrl: body.pictureUrl ?? null });
  });

export const LineClientLive = (fetchLine: FetchLine) =>
  Layer.succeed(LineClient, { push: push(fetchLine), verifyToken: verifyToken(fetchLine), getProfile: getProfile(fetchLine) });

/** For tests only: no runtime path uses it. */
export const LineClientUnwired = Layer.succeed(LineClient, {
  push: () => Effect.die(new Error("LineClient is not wired yet")),
  verifyToken: () => Effect.die(new Error("LineClient is not wired yet")),
  getProfile: () => Effect.die(new Error("LineClient is not wired yet")),
});

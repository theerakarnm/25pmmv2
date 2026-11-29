import { Effect, Option } from "effect";
import { encodeBase64Url, decodeBase64Url } from "./base64url.ts";
import { encryptionKey } from "./settings.ts";
import { Bucket, Clock, Config, Crypto, type ByteRange, type PushMessage } from "./services.ts";

export type Extension = "jpg" | "png" | "mp4";

const UPLOAD_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|mp4)$/;

const UPLOAD_EXTENSIONS: readonly Extension[] = ["jpg", "png", "mp4"];

const CONTENT_TYPES: Record<Extension, string> = { jpg: "image/jpeg", png: "image/png", mp4: "video/mp4" };

export function isUploadKey(key: string, organizationId: string, allowed: readonly Extension[]): boolean {
  if (!key.startsWith(`${organizationId}/`)) return false;
  const extension = UPLOAD_NAME.exec(key.slice(organizationId.length + 1))?.[1];
  return allowed.some((candidate) => candidate === extension);
}

/** Legacy migrated media is stored as a full URL. */
export const isHttpsUrl = (value: string): boolean => value.startsWith("https://") && URL.canParse(value);

const KEY_LABEL = "25pmm:media-url:v1";
const LINK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_LINK_LIFE_MS = 24 * 60 * 60 * 1000;
const MAX_CACHE_SECONDS = 86_400;

const signedText = (key: string, expires: number) => `v1\n${key}\n${expires}`;

const signingKey = (encryption: Uint8Array) => Effect.flatMap(Crypto, (crypto) => crypto.hmacSha256(encryption, KEY_LABEL));

/** Dies when MEDIA_BASE_URL or ENCRYPTION_KEY is unusable, so the dispatch retry and dead letter path applies. */
const signedUrl = (key: string, expires: number) =>
  Effect.gen(function* () {
    const { mediaBaseUrl } = yield* Config;
    if (Option.isNone(mediaBaseUrl)) {
      yield* Effect.logError("MEDIA_BASE_URL is missing or malformed");
      return yield* Effect.die(new Error("MEDIA_BASE_URL is missing or malformed"));
    }
    const crypto = yield* Crypto;
    const signature = yield* crypto.hmacSha256(yield* signingKey(yield* encryptionKey), signedText(key, expires));
    return `${mediaBaseUrl.value}/media/${key}?expires=${expires}&signature=${encodeBase64Url(signature)}`;
  });

/** None when a value is neither an https URL nor an upload key of this clinic. */
const resolveValue = (value: string, organizationId: string, expires: number) => {
  if (isHttpsUrl(value)) return Effect.succeed(Option.some(value));
  if (isUploadKey(value, organizationId, UPLOAD_EXTENSIONS)) return Effect.map(signedUrl(value, expires), Option.some);
  return Effect.succeed(Option.none<string>());
};

/** The same job always gets the same links, so a redelivery repeats its body under the same retry key. */
export const resolveMedia = (message: PushMessage, organizationId: string, scheduledAt: number) =>
  Effect.gen(function* () {
    const { messageType, altText } = message;
    if (messageType === "TEXT" || messageType === "FLEX") return Option.some<PushMessage>({ messageType, content: message.content, previewUrl: message.previewUrl, altText });
    const now = yield* (yield* Clock).nowMs;
    const expires = Math.max(scheduledAt + LINK_TTL_MS, now + MIN_LINK_LIFE_MS);
    const content = yield* resolveValue(message.content, organizationId, expires);
    const previewUrl = message.previewUrl === null ? Option.some(null) : yield* resolveValue(message.previewUrl, organizationId, expires);
    if (Option.isNone(content) || Option.isNone(previewUrl)) return Option.none<PushMessage>();
    return Option.some<PushMessage>({ messageType, content: content.value, previewUrl: previewUrl.value, altText });
  });

const DIGITS = /^\d{1,15}$/;
const RANGE = /^bytes=(\d{0,15})-(\d{0,15})$/;

type Served = { readonly kind: "full" } | { readonly kind: "partial"; readonly start: number; readonly end: number } | { readonly kind: "unsatisfiable" };

/** A header that is not one satisfiable-or-not byte range is ignored, as a multi-range one is. */
function parseRange(header: string | null, size: number): Served {
  const match = header === null ? null : RANGE.exec(header);
  if (match === null) return { kind: "full" };
  const first = match[1] ?? "";
  const last = match[2] ?? "";
  if (first === "" && last === "") return { kind: "full" };
  if (first === "") {
    const suffix = Number(last);
    return suffix === 0 ? { kind: "unsatisfiable" } : { kind: "partial", start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  if (last !== "" && Number(last) < start) return { kind: "full" };
  if (start >= size) return { kind: "unsatisfiable" };
  return { kind: "partial", start, end: last === "" ? size - 1 : Math.min(Number(last), size - 1) };
}

const forbidden = () => new Response(null, { status: 403 });

type Link = { readonly organizationId: string; readonly file: string; readonly extension: Extension; readonly expires: number; readonly signature: Uint8Array };

function parseLink(url: URL): Option.Option<Link> {
  const [, , organizationId, file, ...extra] = url.pathname.split("/");
  const expires = url.searchParams.get("expires");
  const signature = decodeBase64Url(url.searchParams.get("signature") ?? "");
  const extension = UPLOAD_EXTENSIONS.find((candidate) => file?.endsWith(`.${candidate}`));
  if (extra.length > 0 || !organizationId || file === undefined || extension === undefined || !UPLOAD_NAME.test(file)) return Option.none();
  if (expires === null || !DIGITS.test(expires) || Option.isNone(signature)) return Option.none();
  return Option.some({ organizationId, file, extension, expires: Number(expires), signature: signature.value });
}

const readFailed = Effect.logError("media bucket read failed").pipe(Effect.as(new Response(null, { status: 503 })));

function mediaHeaders(link: Link, now: number, length: number): Headers {
  const maxAge = Math.min(Math.floor((link.expires - now) / 1000), MAX_CACHE_SECONDS);
  return new Headers({
    "content-type": CONTENT_TYPES[link.extension],
    "x-content-type-options": "nosniff",
    "accept-ranges": "bytes",
    "content-length": String(length),
    "cache-control": `private, max-age=${maxAge}`,
  });
}

/** Every refusal before the object lookup is the same empty 403, so a caller learns nothing about why. */
export const serveMedia = (request: Request) =>
  Effect.gen(function* () {
    if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
    const link = parseLink(new URL(request.url));
    const now = yield* (yield* Clock).nowMs;
    const { encryptionKey: encryption } = yield* Config;
    if (Option.isNone(link) || Option.isNone(encryption) || now > link.value.expires) return forbidden();
    const { organizationId, file, expires, signature } = link.value;
    const key = `${organizationId}/${file}`;
    const crypto = yield* Crypto;
    if (!(yield* crypto.hmacSha256Check(yield* signingKey(encryption.value), signature, signedText(key, expires)))) return forbidden();

    const bucket = yield* Bucket;
    const size = yield* Effect.either(bucket.head(key));
    if (size._tag === "Left") return yield* readFailed;
    if (Option.isNone(size.right)) return new Response(null, { status: 404 });
    const served = parseRange(request.headers.get("range"), size.right.value);
    if (served.kind === "unsatisfiable") return new Response(null, { status: 416, headers: { "content-range": `bytes */${size.right.value}` } });

    const partial = served.kind === "partial";
    const range: ByteRange | undefined = partial ? { offset: served.start, length: served.end - served.start + 1 } : undefined;
    const headers = mediaHeaders(link.value, now, range?.length ?? size.right.value);
    if (partial) headers.set("content-range", `bytes ${served.start}-${served.end}/${size.right.value}`);
    const status = partial ? 206 : 200;
    if (request.method === "HEAD") return new Response(null, { status, headers });
    const body = yield* Effect.either(bucket.get(key, range));
    if (body._tag === "Left") return yield* readFailed;
    return Option.isNone(body.right) ? new Response(null, { status: 404 }) : new Response(body.right.value, { status, headers });
  });

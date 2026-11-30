import { Effect, Option } from "effect";
import { Config, type PushMessage } from "./services.ts";

export type Extension = "jpg" | "png" | "mp4";

const UPLOAD_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|mp4)$/;

const UPLOAD_EXTENSIONS: readonly Extension[] = ["jpg", "png", "mp4"];

export function isUploadKey(key: string, organizationId: string, allowed: readonly Extension[]): boolean {
  if (!key.startsWith(`${organizationId}/`)) return false;
  const extension = UPLOAD_NAME.exec(key.slice(organizationId.length + 1))?.[1];
  return allowed.some((candidate) => candidate === extension);
}

/** Legacy migrated media is stored as a full URL. */
export const isHttpsUrl = (value: string): boolean => value.startsWith("https://") && URL.canParse(value);

/** Dies when MEDIA_BASE_URL is unusable, so the dispatch retry and dead letter path applies. */
const publicUrl = (key: string) =>
  Effect.gen(function* () {
    const { mediaBaseUrl } = yield* Config;
    if (Option.isNone(mediaBaseUrl)) {
      yield* Effect.logError("MEDIA_BASE_URL is missing or malformed");
      return yield* Effect.die(new Error("MEDIA_BASE_URL is missing or malformed"));
    }
    return `${mediaBaseUrl.value}/${key}`;
  });

/** None when a value is neither an https URL nor an upload key of this clinic. */
const resolveValue = (value: string, organizationId: string) => {
  if (isHttpsUrl(value)) return Effect.succeed(Option.some(value));
  if (isUploadKey(value, organizationId, UPLOAD_EXTENSIONS)) return Effect.map(publicUrl(value), Option.some);
  return Effect.succeed(Option.none<string>());
};

export const resolveMedia = (message: PushMessage, organizationId: string) =>
  Effect.gen(function* () {
    const { messageType, altText } = message;
    if (messageType === "TEXT" || messageType === "FLEX") return Option.some<PushMessage>({ messageType, content: message.content, previewUrl: message.previewUrl, altText });
    const content = yield* resolveValue(message.content, organizationId);
    const previewUrl = message.previewUrl === null ? Option.some(null) : yield* resolveValue(message.previewUrl, organizationId);
    if (Option.isNone(content) || Option.isNone(previewUrl)) return Option.none<PushMessage>();
    return Option.some<PushMessage>({ messageType, content: content.value, previewUrl: previewUrl.value, altText });
  });

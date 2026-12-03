import { HttpApiBuilder, HttpServerRequest } from "@effect/platform";
import { Effect, Stream } from "effect";
import { Api, CurrentStaff, type UploadKind } from "./api.ts";
import { InvalidUpload, LengthRequired, PayloadTooLarge, StorageUnavailable, UnsupportedMediaType } from "./errors.ts";
import { Bucket, Crypto, type BucketFailure } from "./services.ts";

const MB = 1024 * 1024;

export const IMAGE_MAX_BYTES = 10 * MB;
export const PREVIEW_MAX_BYTES = 1 * MB;
export const VIDEO_MAX_BYTES = 200 * MB;

type Extension = "jpg" | "png" | "mp4";

type UploadRule = { readonly extensions: ReadonlyMap<string, Extension>; readonly maxBytes: number };

const imageTypes = new Map<string, Extension>([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
]);

const rules: Record<UploadKind, UploadRule> = {
  image: { extensions: imageTypes, maxBytes: IMAGE_MAX_BYTES },
  preview: { extensions: imageTypes, maxBytes: PREVIEW_MAX_BYTES },
  video: { extensions: new Map<string, Extension>([["video/mp4", "mp4"]]), maxBytes: VIDEO_MAX_BYTES },
};

const DIGITS = /^\d{1,15}$/;

const parseContentLength = (header: string | undefined): number | undefined => (header !== undefined && DIGITS.test(header) ? Number(header) : undefined);

function uploadFailure(reason: BucketFailure["reason"]): Effect.Effect<never, InvalidUpload | StorageUnavailable> {
  if (reason === "length_mismatch") return Effect.fail(new InvalidUpload());
  return Effect.logError("bucket put failed").pipe(Effect.annotateLogs({ operation: "upload" }), Effect.zipRight(Effect.fail(new StorageUnavailable())));
}

export const UploadsGroupLive = HttpApiBuilder.group(Api, "uploads", (handlers) =>
  handlers.handle("upload", ({ urlParams }) =>
    Effect.gen(function* () {
      const { organizationId } = yield* CurrentStaff;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const rule = rules[urlParams.kind];
      // Every check reads headers only, so a refused upload costs no body bytes.
      const contentType = request.headers["content-type"] ?? "";
      const extension = rule.extensions.get(contentType);
      if (extension === undefined) return yield* new UnsupportedMediaType();
      const size = parseContentLength(request.headers["content-length"]);
      if (size === undefined) return yield* new LengthRequired();
      if (size === 0) return yield* new InvalidUpload();
      if (size > rule.maxBytes) return yield* new PayloadTooLarge();

      const bucket = yield* Bucket;
      const key = `${organizationId}/${(yield* Crypto).uuid()}.${extension}`;
      yield* bucket.put(key, Stream.toReadableStream(request.stream), size, contentType).pipe(Effect.catchAll(({ reason }) => uploadFailure(reason)));
      return { key };
    }),
  ),
);

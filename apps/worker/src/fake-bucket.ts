import { Effect, Layer, Option } from "effect";
import { Bucket, BucketFailure } from "./services.ts";

export type StoredObject = { readonly size: number; readonly contentType: string };

export type FakeBucket = {
  readonly layer: Layer.Layer<Bucket>;
  readonly objects: Map<string, StoredObject>;
  readonly heads: string[];
  readonly puts: string[];
};

export type FakeBucketOptions = {
  /** Runs inside head, so a test can change the world between a handler's reads and its writes. */
  readonly onHead?: (key: string) => Promise<void>;
  readonly putFailure?: BucketFailure["reason"];
  readonly headFailure?: BucketFailure["reason"];
};

async function readBytes(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(body).arrayBuffer());
}

/** In-memory bucket. Like R2 with a fixed-length body, it refuses a body whose length differs from the declared size. */
export function makeFakeBucket(options: FakeBucketOptions = {}): FakeBucket {
  const objects = new Map<string, StoredObject>();
  const heads: string[] = [];
  const puts: string[] = [];
  const layer = Layer.succeed(Bucket, {
    put: (key, body, size, contentType) =>
      Effect.gen(function* () {
        puts.push(key);
        if (options.putFailure !== undefined) return yield* new BucketFailure({ reason: options.putFailure });
        const bytes = yield* Effect.promise(() => readBytes(body));
        if (bytes.length !== size) return yield* new BucketFailure({ reason: "length_mismatch" });
        objects.set(key, { size, contentType });
      }),
    head: (key) =>
      Effect.gen(function* () {
        heads.push(key);
        if (options.headFailure !== undefined) return yield* new BucketFailure({ reason: options.headFailure });
        if (options.onHead !== undefined) yield* Effect.promise(() => options.onHead?.(key) ?? Promise.resolve());
        return Option.fromNullable(objects.get(key)?.size);
      }),
  });
  return { layer, objects, heads, puts };
}

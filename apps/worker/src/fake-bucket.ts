import { Effect, Layer, Option } from "effect";
import { Bucket, BucketFailure } from "./services.ts";

/** Without bytes, the object reads as that many zero bytes. */
export type StoredObject = { readonly size: number; readonly contentType: string; readonly bytes?: Uint8Array };

export type FakeBucket = {
  readonly layer: Layer.Layer<Bucket>;
  readonly objects: Map<string, StoredObject>;
  readonly heads: string[];
  readonly gets: string[];
  readonly puts: string[];
};

export type FakeBucketOptions = {
  /** Runs inside head, so a test can change the world between a handler's reads and its writes. */
  readonly onHead?: (key: string) => Promise<void>;
  readonly putFailure?: BucketFailure["reason"];
  readonly headFailure?: BucketFailure["reason"];
  readonly getFailure?: BucketFailure["reason"];
};

async function readBytes(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(body).arrayBuffer());
}

/** In-memory bucket. Like R2 with a fixed-length body, it refuses a body whose length differs from the declared size. */
export function makeFakeBucket(options: FakeBucketOptions = {}): FakeBucket {
  const objects = new Map<string, StoredObject>();
  const heads: string[] = [];
  const gets: string[] = [];
  const puts: string[] = [];
  const layer = Layer.succeed(Bucket, {
    put: (key, body, size, contentType) =>
      Effect.gen(function* () {
        puts.push(key);
        if (options.putFailure !== undefined) return yield* new BucketFailure({ reason: options.putFailure });
        const bytes = yield* Effect.promise(() => readBytes(body));
        if (bytes.length !== size) return yield* new BucketFailure({ reason: "length_mismatch" });
        objects.set(key, { size, contentType, bytes });
      }),
    head: (key) =>
      Effect.gen(function* () {
        heads.push(key);
        if (options.headFailure !== undefined) return yield* new BucketFailure({ reason: options.headFailure });
        if (options.onHead !== undefined) yield* Effect.promise(() => options.onHead?.(key) ?? Promise.resolve());
        return Option.fromNullable(objects.get(key)?.size);
      }),
    get: (key, range) =>
      Effect.gen(function* () {
        gets.push(key);
        if (options.getFailure !== undefined) return yield* new BucketFailure({ reason: options.getFailure });
        const stored = objects.get(key);
        if (stored === undefined) return Option.none();
        const bytes = stored.bytes ?? new Uint8Array(stored.size);
        const slice = range === undefined ? bytes : bytes.slice(range.offset, range.offset + range.length);
        return Option.some(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(slice);
              controller.close();
            },
          }),
        );
      }),
  });
  return { layer, objects, heads, gets, puts };
}

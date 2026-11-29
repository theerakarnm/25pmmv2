import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { makeFakeBucket, type FakeBucket } from "./fake-bucket.ts";
import { openLocalWorkerEnv, type LocalWorkerEnv } from "./local-d1.ts";
import { exec, seedOrg, seedStaff } from "./test-support.ts";
import { LineClientUnwired } from "./services.ts";
import { makeHandler } from "./worker.ts";

const MB = 1024 * 1024;
const CHUNK_BYTES = MB;
const KEY_PATTERN = /^([a-z-]+)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|mp4)$/;

let local: LocalWorkerEnv;
let bucket: FakeBucket;
let handler: (request: Request) => Promise<Response>;
let staffA: string;
let staffB: string;

beforeAll(async () => {
  local = await openLocalWorkerEnv();
}, 30_000);

afterAll(async () => {
  await local.dispose();
});

beforeEach(async () => {
  for (const table of ["sessions", "staff_users", "organizations"]) await exec(local.env.DB, `DELETE FROM ${table}`);
  await seedOrg(local.env.DB, "org-a");
  await seedOrg(local.env.DB, "org-b");
  staffA = await seedStaff(local.env.DB, "org-a", "staff-a", "STAFF");
  staffB = await seedStaff(local.env.DB, "org-b", "staff-b", "STAFF");
  bucket = makeFakeBucket();
  handler = makeHandler(local.env, LineClientUnwired, bucket.layer);
});

type Body = { readonly stream: ReadableStream<Uint8Array>; readonly pulls: () => number };

/** highWaterMark 0 so nothing is pulled until a reader asks, which makes "never read" observable. */
function bodyOf(size: number): Body {
  let pulls = 0;
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls += 1;
        const next = Math.min(CHUNK_BYTES, size - sent);
        if (next <= 0) return controller.close();
        sent += next;
        controller.enqueue(new Uint8Array(next));
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, pulls: () => pulls };
}

type Send = { kind?: string; type?: string | null; length?: string | null; bodySize?: number; cookie?: string | null; extra?: Record<string, string> };

async function upload({ kind = "image", type = "image/png", length, bodySize = 3, cookie = staffA, extra = {} }: Send): Promise<{ response: Response; body: Body }> {
  const body = bodyOf(bodySize);
  const headers = new Headers(extra);
  if (type !== null) headers.set("content-type", type);
  const declared = length === undefined ? String(bodySize) : length;
  if (declared !== null) headers.set("content-length", declared);
  if (cookie !== null) headers.set("cookie", cookie);
  const request = new Request(`https://api.test/uploads?kind=${kind}`, { method: "POST", headers, body: body.stream, duplex: "half" });
  return { response: await handler(request), body };
}

describe("POST /uploads", () => {
  test("refuses a request without a session and never reads the body", async () => {
    const { response, body } = await upload({ cookie: null });

    expect(response.status).toBe(401);
    expect(body.pulls()).toBe(0);
    expect(bucket.puts).toEqual([]);
  });

  test("stores the bytes under the clinic's prefix with the content type and returns the key", async () => {
    const { response } = await upload({ kind: "image", type: "image/png", bodySize: 5 });

    expect(response.status).toBe(201);
    const { key } = (await response.json()) as { key: string };
    expect(KEY_PATTERN.exec(key)?.[1]).toBe("org-a");
    expect(key.endsWith(".png")).toBe(true);
    expect(bucket.objects.get(key)).toMatchObject({ size: 5, contentType: "image/png" });
  });

  test("the extension comes from the content type, never from a filename", async () => {
    const { response } = await upload({ kind: "image", type: "image/jpeg", extra: { "content-disposition": 'attachment; filename="evil.exe"', "x-filename": "evil.exe" } });

    const { key } = (await response.json()) as { key: string };
    expect(key.endsWith(".jpg")).toBe(true);
  });

  test("keys of different clinics carry their own prefix", async () => {
    const { response } = await upload({ cookie: staffB });

    const { key } = (await response.json()) as { key: string };
    expect(KEY_PATTERN.exec(key)?.[1]).toBe("org-b");
  });

  test("accepts a video as mp4", async () => {
    const { response } = await upload({ kind: "video", type: "video/mp4" });

    const { key } = (await response.json()) as { key: string };
    expect(key.endsWith(".mp4")).toBe(true);
  });

  const exactLimits = [
    { kind: "image", type: "image/jpeg", bytes: 10 * MB },
    { kind: "preview", type: "image/png", bytes: 1 * MB },
    { kind: "video", type: "video/mp4", bytes: 200 * MB },
  ];
  for (const { kind, type, bytes } of exactLimits) {
    test(`accepts a ${kind} of exactly the limit`, async () => {
      const { response } = await upload({ kind, type, bodySize: bytes });

      expect(response.status).toBe(201);
      const { key } = (await response.json()) as { key: string };
      expect(bucket.objects.get(key)?.size).toBe(bytes);
    }, 30_000);
  }

  const refusals: { name: string; send: Send; status: number }[] = [
    { name: "an image one byte over 10 MB", send: { kind: "image", type: "image/png", length: String(10 * MB + 1) }, status: 413 },
    { name: "a preview one byte over 1 MB", send: { kind: "preview", type: "image/jpeg", length: String(MB + 1) }, status: 413 },
    { name: "a video one byte over 200 MB", send: { kind: "video", type: "video/mp4", length: String(200 * MB + 1) }, status: 413 },
    { name: "a missing Content-Length", send: { length: null }, status: 411 },
    { name: "a Content-Length that is not a number", send: { length: "abc" }, status: 411 },
    { name: "a negative Content-Length", send: { length: "-5" }, status: 411 },
    { name: "a Content-Length with a decimal point", send: { length: "1.5" }, status: 411 },
    { name: "a zero length", send: { length: "0", bodySize: 0 }, status: 400 },
    { name: "an unknown kind", send: { kind: "audio" }, status: 400 },
    { name: "a missing kind", send: { kind: "" }, status: 400 },
    { name: "a gif for an image", send: { kind: "image", type: "image/gif" }, status: 415 },
    { name: "a video type for an image kind", send: { kind: "image", type: "video/mp4" }, status: 415 },
    { name: "an image type for a video kind", send: { kind: "video", type: "image/png" }, status: 415 },
    { name: "a video type for a preview kind", send: { kind: "preview", type: "video/mp4" }, status: 415 },
    { name: "a missing content type", send: { type: null }, status: 415 },
    { name: "an HTML content type", send: { type: "text/html" }, status: 415 },
  ];
  for (const { name, send, status } of refusals) {
    test(`refuses ${name} with ${status}, reads no body and stores nothing`, async () => {
      const { response, body } = await upload(send);

      expect(response.status).toBe(status);
      expect(body.pulls()).toBe(0);
      expect(bucket.puts).toEqual([]);
    });
  }

  test("a body that is shorter than its Content-Length is a 400 and nothing is stored", async () => {
    const { response } = await upload({ length: "10", bodySize: 5 });

    expect(response.status).toBe(400);
    expect(bucket.objects.size).toBe(0);
  });

  test("a storage outage is a 503, not a client error", async () => {
    bucket = makeFakeBucket({ putFailure: "unavailable" });
    handler = makeHandler(local.env, LineClientUnwired, bucket.layer);

    const { response } = await upload({});

    expect(response.status).toBe(503);
    expect(bucket.objects.size).toBe(0);
  });
});

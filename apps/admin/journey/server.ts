import { join } from "node:path";
import { openLocalWorkerEnv } from "../../worker/src/local-d1.ts";
import { LineClientLive } from "../../worker/src/services.ts";
import { fixedClock } from "../../worker/src/test-support.ts";
import { makeHandler } from "../../worker/src/worker.ts";

const DIST = join(import.meta.dir, "..", "dist");

export const PINNED_NOW = Date.parse("2026-12-02T03:00:00Z");

export type RecordedRequest = { readonly method: string; readonly path: string };

export type JourneyServer = {
  readonly origin: string;
  readonly env: Env;
  /** Every request that reached the worker handler; static files are not listed. */
  readonly requests: RecordedRequest[];
  /** Every outbound LINE call the worker attempted. */
  readonly lineCalls: string[];
  readonly close: () => Promise<void>;
};

// Same rule as routeRequest in apps/worker/src/worker.ts, copied on purpose: it is not exported and spa.test.ts covers the original.
function isStatic(request: Request): boolean {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  if (request.headers.get("sec-fetch-mode") === "navigate") return true;
  if (request.headers.get("accept")?.includes("text/html") === true) return true;
  const { pathname } = new URL(request.url);
  return pathname.startsWith("/assets/") || pathname === "/favicon.ico";
}

async function staticResponse(pathname: string): Promise<Response> {
  const asset = pathname.startsWith("/assets/") || pathname === "/favicon.ico";
  const file = Bun.file(join(DIST, asset ? pathname : "index.html"));
  return (await file.exists()) ? new Response(file) : new Response("not found", { status: 404 });
}

/** The real worker over a fresh local D1, serving the built admin app from the same origin. */
export async function startServer(): Promise<JourneyServer> {
  const local = await openLocalWorkerEnv();
  const requests: RecordedRequest[] = [];
  const lineCalls: string[] = [];
  const recordingFetch = async (url: string): Promise<Response> => {
    lineCalls.push(url);
    return new Response("journey must not call LINE", { status: 500 });
  };
  const handler = makeHandler(local.env, LineClientLive(recordingFetch), undefined, fixedClock(PINNED_NOW));
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      if (isStatic(request)) return staticResponse(new URL(request.url).pathname);
      requests.push({ method: request.method, path: new URL(request.url).pathname });
      return handler(request);
    },
  });
  return {
    origin: `http://localhost:${server.port}`,
    env: local.env,
    requests,
    lineCalls,
    close: async () => {
      await server.stop(true);
      await local.dispose();
    },
  };
}

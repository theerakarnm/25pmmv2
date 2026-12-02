import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { openLocalWorkerEnv, type LocalWorkerEnv } from "./local-d1.ts";
import worker from "./worker.ts";

const SHELL = "<!doctype html><title>shell</title>";

const fakeAssets: Fetcher = {
  fetch: async (input, init) => {
    const { pathname } = new URL(new Request(input, init).url);
    if (pathname === "/assets/x.js") return new Response("console.log(1)", { headers: { "content-type": "text/javascript" } });
    return new Response(SHELL, { headers: { "content-type": "text/html; charset=utf-8" } });
  },
  connect: () => {
    throw new Error("not used");
  },
};

let local: LocalWorkerEnv;

beforeAll(async () => {
  local = await openLocalWorkerEnv();
});

afterAll(async () => {
  await local.dispose();
});

function request(path: string, init: RequestInit = {}): Promise<Response> {
  return worker.fetch(new Request(`https://app.test${path}`, init), { ...local.env, ASSETS: fakeAssets });
}

const navigate = { "sec-fetch-mode": "navigate" };
const json = { accept: "application/json" };

describe("admin SPA serving", () => {
  test("a browser navigation to a client route gets the app shell", async () => {
    for (const path of ["/patients", "/sign-in", "/staff/set-password"]) {
      const response = await request(path, { headers: navigate });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(SHELL);
    }
  });

  test("a client that asks for html without Sec-Fetch-Mode gets the app shell", async () => {
    const response = await request("/patients", { headers: { accept: "text/html,application/xhtml+xml" } });
    expect(await response.text()).toBe(SHELL);
  });

  test("a fetch for patients with a json accept reaches the API and is unauthorized", async () => {
    const response = await request("/patients", { headers: json });
    expect(response.status).toBe(401);
    expect(response.headers.get("content-type")).toContain("application/json");
  });

  test("a fetch for the current staff member reaches the API and is unauthorized", async () => {
    const response = await request("/me", { headers: json });
    expect(response.status).toBe(401);
    expect(response.headers.get("content-type")).toContain("application/json");
  });

  test("a sign-in post reaches the API even when it looks like a navigation", async () => {
    const response = await request("/sign-in", {
      method: "POST",
      headers: { ...navigate, accept: "text/html", "content-type": "application/json" },
      body: JSON.stringify({ email: "nobody@clinic.test", password: "wrong-password-value" }),
    });
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain("shell");
  });

  test("a static asset comes from the assets binding", async () => {
    const response = await request("/assets/x.js");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("console.log(1)");
    expect(response.headers.get("content-type")).toBe("text/javascript");
  });

  test("assets and API responses both vary on Sec-Fetch-Mode and Accept", async () => {
    const asset = await request("/patients", { headers: navigate });
    const api = await request("/me", { headers: json });
    expect(asset.headers.get("vary")).toBe("Sec-Fetch-Mode, Accept");
    expect(api.headers.get("vary")).toContain("Sec-Fetch-Mode, Accept");
  });

  test("a navigation without the assets binding fails loudly instead of falling through to the API", async () => {
    // getPlatformProxy supplies a real ASSETS binding, so remove it explicitly.
    const { ASSETS: _assets, ...withoutAssets } = local.env as typeof local.env & { ASSETS?: Fetcher };
    const response = await worker.fetch(new Request("https://app.test/patients", { headers: navigate }), withoutAssets);
    expect(response.status).toBe(500);
  });

  test("API responses are not cached", async () => {
    const api = await request("/me", { headers: json });
    expect(api.headers.get("cache-control")).toBe("no-store");
  });
});

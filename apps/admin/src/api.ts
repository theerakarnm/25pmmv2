export type ApiResult =
  | { readonly kind: "ok"; readonly status: number; readonly body: unknown }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "failed"; readonly status: number | null };

// The session cookie is HttpOnly and same-origin, so the browser attaches it; this code never sees it.
export async function request(path: string, init: { readonly method?: string; readonly body?: unknown } = {}): Promise<ApiResult> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: init.method ?? "GET",
      credentials: "include",
      headers: init.body === undefined ? { accept: "application/json" } : { accept: "application/json", "content-type": "application/json" },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
  } catch {
    return { kind: "failed", status: null };
  }
  if (response.status === 401) return { kind: "unauthorized" };
  if (!response.ok) return { kind: "failed", status: response.status };
  const text = await response.text().catch(() => "");
  if (text === "") return { kind: "ok", status: response.status, body: undefined };
  try {
    return { kind: "ok", status: response.status, body: JSON.parse(text) };
  } catch {
    return { kind: "failed", status: response.status };
  }
}

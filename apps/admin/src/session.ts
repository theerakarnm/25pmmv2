export type Role = "ADMIN" | "STAFF";

export type Session = {
  readonly staffId?: string;
  readonly name: string;
  readonly role: Role;
  readonly clinicName: string;
  readonly timezone?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isRole(value: unknown): value is Role {
  return value === "ADMIN" || value === "STAFF";
}

// Mirrors MeResponse in apps/worker/src/api.ts; staffId and timezone are optional because the worker may not send them yet.
export function parseSession(body: unknown): Session | null {
  if (!isRecord(body)) return null;
  const { staffName, clinicName, role, staffId, timezone } = body;
  if (typeof staffName !== "string" || typeof clinicName !== "string" || !isRole(role)) return null;
  return {
    name: staffName,
    clinicName,
    role,
    ...(typeof staffId === "string" ? { staffId } : {}),
    ...(typeof timezone === "string" ? { timezone } : {}),
  };
}

export function initialsOf(name: string): string {
  const words = name.trim().split(/\s+/).filter((word) => word !== "");
  const first = words[0];
  if (first === undefined) return "?";
  const last = words.length > 1 ? words[words.length - 1] : undefined;
  return [first, last].flatMap((word) => (word === undefined ? [] : [Array.from(word)[0] ?? ""])).join("").toUpperCase();
}

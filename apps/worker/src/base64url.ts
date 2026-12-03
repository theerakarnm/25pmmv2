import { Option } from "effect";

const ALPHABET = /^[A-Za-z0-9_-]*$/;

export function encodeBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeBase64Url(value: string): Option.Option<Uint8Array> {
  // A remainder of 1 character is never produced by encoding, and atob would throw on it.
  if (!ALPHABET.test(value) || value.length % 4 === 1) return Option.none();
  const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  return Option.some(Uint8Array.from(atob(padded), (char) => char.charCodeAt(0)));
}

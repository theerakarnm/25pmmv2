import { Effect, Option } from "effect";
import { decodeBase64Url, encodeBase64Url } from "./base64url.ts";
import { Crypto } from "./services.ts";

export const PBKDF2_ITERATIONS = 100_000;
const SALT_BYTES = 16;
const HASH_BYTES = 32;

export type PasswordHash = {
  readonly iterations: number;
  readonly salt: Uint8Array;
  readonly hash: Uint8Array;
};

/** Format: pbkdf2-sha256$<iterations>$<salt>$<hash>. None means the stored value is corrupt. */
export function parsePasswordHash(stored: string): Option.Option<PasswordHash> {
  const [scheme, iterationsText, saltText, hashText, ...extra] = stored.split("$");
  if (scheme !== "pbkdf2-sha256" || extra.length > 0) return Option.none();
  if (iterationsText === undefined || !/^[1-9][0-9]*$/.test(iterationsText)) return Option.none();
  const iterations = Number(iterationsText);
  // workerd rejects PBKDF2 above this limit, so a larger stored value can never verify.
  if (iterations > PBKDF2_ITERATIONS) return Option.none();
  if (saltText === undefined || hashText === undefined) return Option.none();
  const salt = decodeBase64Url(saltText);
  const hash = decodeBase64Url(hashText);
  if (Option.isNone(salt) || Option.isNone(hash)) return Option.none();
  if (salt.value.length !== SALT_BYTES || hash.value.length !== HASH_BYTES) return Option.none();
  return Option.some({ iterations, salt: salt.value, hash: hash.value });
}

export function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  return difference === 0;
}

/** Writes the format parsePasswordHash reads. */
export function hashPassword(password: string) {
  return Effect.gen(function* () {
    const crypto = yield* Crypto;
    const salt = crypto.randomBytes(SALT_BYTES);
    const hash = yield* crypto.pbkdf2Sha256(password, salt, PBKDF2_ITERATIONS, HASH_BYTES);
    return `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${encodeBase64Url(salt)}$${encodeBase64Url(hash)}`;
  });
}

export function verifyPassword(password: string, stored: PasswordHash) {
  return Effect.gen(function* () {
    const crypto = yield* Crypto;
    const derived = yield* crypto.pbkdf2Sha256(password, stored.salt, stored.iterations, stored.hash.length);
    return constantTimeEqual(derived, stored.hash);
  });
}

/** Spends the same time as a real verify so unknown accounts are not distinguishable by latency. */
export function spendDummyDerive(password: string) {
  return Effect.gen(function* () {
    const crypto = yield* Crypto;
    yield* crypto.pbkdf2Sha256(password, crypto.randomBytes(SALT_BYTES), PBKDF2_ITERATIONS, HASH_BYTES);
  });
}

/** Compares SHA-256 digests so both sides have the same length and the comparison time does not depend on where they differ. */
export function secretsEqual(left: string, right: string) {
  return Effect.gen(function* () {
    const crypto = yield* Crypto;
    const encoder = new TextEncoder();
    return constantTimeEqual(encoder.encode(yield* crypto.sha256Hex(left)), encoder.encode(yield* crypto.sha256Hex(right)));
  });
}

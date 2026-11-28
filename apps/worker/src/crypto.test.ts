import { describe, expect, test } from "bun:test";
import { Effect, Option } from "effect";
import { decodeBase64Url, encodeBase64Url } from "./base64url.ts";
import { Crypto, CryptoLive } from "./services.ts";

const KEY = Uint8Array.from({ length: 32 }, (_, index) => index);
const SECRET_AAD = "25pmm:line_channel_secret:org1:v1";

const run = <A>(use: (crypto: Effect.Effect.Success<typeof Crypto>) => Effect.Effect<A>) =>
  Effect.runPromise(Effect.flatMap(Crypto, use).pipe(Effect.provide(CryptoLive)));

describe("Crypto encrypt and decrypt", () => {
  test("round trips a value and gives a different ciphertext for the same input each time", async () => {
    const first = await run((crypto) => crypto.encrypt(KEY, "fake-plaintext", SECRET_AAD));
    const second = await run((crypto) => crypto.encrypt(KEY, "fake-plaintext", SECRET_AAD));

    expect(first).not.toBe(second);
    expect(first).not.toContain("fake-plaintext");
    expect(await run((crypto) => crypto.decrypt(KEY, first, SECRET_AAD))).toEqual(Option.some("fake-plaintext"));
  });

  test("stores 12 IV bytes followed by the ciphertext and 16 tag bytes as base64url", async () => {
    const stored = await run((crypto) => crypto.encrypt(KEY, "abc", SECRET_AAD));

    const bytes = decodeBase64Url(stored);
    expect(Option.isSome(bytes) ? bytes.value.length : 0).toBe(12 + 3 + 16);
  });

  test("refuses a ciphertext with one flipped byte", async () => {
    const stored = await run((crypto) => crypto.encrypt(KEY, "fake-plaintext", SECRET_AAD));
    const bytes = Option.getOrThrow(decodeBase64Url(stored)).slice();
    bytes[14] = (bytes[14] ?? 0) ^ 1;

    expect(await run((crypto) => crypto.decrypt(KEY, encodeBase64Url(bytes), SECRET_AAD))).toEqual(Option.none());
  });

  test("refuses a ciphertext when the column, clinic or key version in the context differs", async () => {
    const stored = await run((crypto) => crypto.encrypt(KEY, "fake-plaintext", SECRET_AAD));

    for (const aad of ["25pmm:line_channel_token:org1:v1", "25pmm:line_channel_secret:org2:v1", "25pmm:line_channel_secret:org1:v2"]) {
      expect(await run((crypto) => crypto.decrypt(KEY, stored, aad))).toEqual(Option.none());
    }
  });

  test("refuses text that is not base64url or is too short to hold an IV and tag", async () => {
    for (const stored of ["", "AAAA", "not base64url!"]) {
      expect(await run((crypto) => crypto.decrypt(KEY, stored, SECRET_AAD))).toEqual(Option.none());
    }
  });
});

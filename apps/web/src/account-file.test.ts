import { describe, expect, it } from "vitest";
import {
  AccountFileError,
  UnsupportedAccountFormatError,
  KDF_LIMITS,
  PasswordCheckError,
  WrongPasswordError,
  decodeBase64,
  encodeBase64,
  importVaultKey,
  newKdf,
  newVaultKeyBytes,
  openAccountFile,
  parseSealedAccountFile,
  sealAccountFile,
  unwrapVaultKeyBytes,
  validateKdf,
  wrapVaultKey,
  type AccountFileHeader,
} from "./account-file";
import { deriveWrappingKey } from "./account-kdf";

// The format checks don't depend on cost; the floor keeps the suite fast.
const cost = { memoryKiB: KDF_LIMITS.minMemoryKiB, passes: 1 };
const password = "correct horse battery staple again";

async function wrapped() {
  const raw = newVaultKeyBytes();
  const kdf = newKdf(cost);
  const header = await wrapVaultKey(
    raw,
    await deriveWrappingKey(password, kdf),
    kdf,
  );
  return { raw, header };
}
const unwrap = async (header: AccountFileHeader, secret = password) =>
  unwrapVaultKeyBytes(header, await deriveWrappingKey(secret, header.kdf));

async function sealed(payload: unknown = { hello: "world" }) {
  const raw = newVaultKeyBytes();
  const vaultKey = await importVaultKey(raw);
  return { raw, vaultKey, text: await sealAccountFile(vaultKey, payload) };
}
const edit = (text: string, change: (file: Record<string, string>) => void) => {
  const file = JSON.parse(text);
  change(file);
  return JSON.stringify(file);
};
const flip = (value: string) => {
  const bytes = decodeBase64(value, 1, 10_000_000);
  bytes[bytes.length - 1] ^= 1;
  return encodeBase64(bytes);
};

describe("the account file", () => {
  it("round trips under the vault key and shows nothing but its format", async () => {
    const payload = { stack: "hash-based", pools: [{ chainId: "1" }] };
    const { text, vaultKey } = await sealed(payload);
    const file = JSON.parse(text);
    expect(Object.keys(file)).toEqual([
      "format",
      "stack",
      "nonce",
      "ciphertext",
    ]);
    expect(file).toMatchObject({ format: "seal-account", stack: "hash-based" });
    expect(decodeBase64(file.nonce, 12)).toHaveLength(12);
    expect(text).not.toContain("pools");
    expect(
      await openAccountFile(parseSealedAccountFile(text), vaultKey),
    ).toEqual(payload);
  });

  it("is AES-256-GCM under the vault key, its additional data `seal-account|hash-based`", async () => {
    const { text, raw } = await sealed({ a: 1 });
    const file = JSON.parse(text);
    const plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: decodeBase64(file.nonce, 12),
        additionalData: new TextEncoder().encode("seal-account|hash-based"),
      },
      await crypto.subtle.importKey(
        "raw",
        raw as BufferSource,
        "AES-GCM",
        false,
        ["decrypt"],
      ),
      decodeBase64(file.ciphertext, 16, 10_000_000),
    );
    expect(JSON.parse(new TextDecoder().decode(plain))).toEqual({ a: 1 });
  });

  it("opens only under its own words' key, and only unchanged", async () => {
    const { text, vaultKey } = await sealed();
    const other = await importVaultKey(newVaultKeyBytes());
    await expect(
      openAccountFile(parseSealedAccountFile(text), other),
    ).rejects.toThrow("other recovery words, or it was changed");
    for (const field of ["nonce", "ciphertext"])
      await expect(
        openAccountFile(
          parseSealedAccountFile(
            edit(text, (f) => (f[field] = flip(f[field]))),
          ),
          vaultKey,
        ),
      ).rejects.toThrow(AccountFileError);
  });

  it("refuses every account format with an unsupported format, and says why", () => {
    for (const stack of [undefined, "unknown"]) {
      expect(() => parseSealedAccountFile(JSON.stringify({ format: "seal-account", stack }))).toThrow(UnsupportedAccountFormatError);
    }
    expect(() =>
      parseSealedAccountFile(
        JSON.stringify({ format: "seal-account", version: 4 }),
      ),
    ).toThrow(/unsupported format/);
  });

  it("rejects malformed files and non-canonical encodings", async () => {
    const { text } = await sealed();
    expect(() => parseSealedAccountFile("not json")).toThrow(AccountFileError);
    expect(() =>
      parseSealedAccountFile(JSON.stringify({ format: "seal-transfer" })),
    ).toThrow("SEAL account file");
    expect(() =>
      parseSealedAccountFile(edit(text, (file) => (file.account = "plain"))),
    ).toThrow("damaged");
    // Same bytes, unpadded: rejected.
    const padded = (await sealed({ a: 1 })).text;
    expect(JSON.parse(padded).ciphertext).toMatch(/=$/);
    expect(() =>
      parseSealedAccountFile(
        edit(padded, (f) => (f.ciphertext = f.ciphertext.replace(/=+$/, ""))),
      ),
    ).toThrow(AccountFileError);
    expect(() =>
      parseSealedAccountFile(
        edit(text, (file) => (file.nonce = encodeBase64(new Uint8Array(16)))),
      ),
    ).toThrow(AccountFileError);
    expect(() => parseSealedAccountFile("x".repeat(8_000_001))).toThrow(
      "too large",
    );
  });
});

describe("the device password's key wrap", () => {
  it("gives back exactly the vault key it wrapped", async () => {
    const { raw, header } = await wrapped();
    expect(await unwrap(header)).toEqual(raw);
  });

  it("rejects a wrong password without decrypting anything", async () => {
    const { header } = await wrapped();
    await expect(unwrap(header, `${password}!`)).rejects.toBeInstanceOf(
      WrongPasswordError,
    );
  });
  it("never reports a browser failure as a wrong password", async () => {
    const { header } = await wrapped();
    // A key this browser can't use for the job (here: an HMAC key) fails with another error
    // than AES-GCM's OperationError. The password may be right: say so, never "wrong".
    const unusable = await crypto.subtle.generateKey(
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const failure = await unwrapVaultKeyBytes(header, unusable).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(PasswordCheckError);
    expect(failure).not.toBeInstanceOf(WrongPasswordError);
    expect((failure as Error).message).toMatch(/couldn’t check the password/);
  });
  it("refuses hostile or out-of-range key derivation parameters before deriving", () => {
    const base = newKdf(cost);
    for (const [change, message] of [
      [{ memoryKiB: 4 * 1024 * 1024 }, "safe range"],
      [{ memoryKiB: KDF_LIMITS.maxMemoryKiB + 1 }, "safe range"],
      [{ memoryKiB: 1024 }, "safe range"],
      [{ passes: 0 }, "safe range"],
      [{ passes: 1_000_000 }, "safe range"],
      [{ memoryKiB: KDF_LIMITS.maxMemoryKiB, passes: 5 }, "safe range"],
      [{ memoryKiB: 65_536.5 }, "safe range"],
      [{ memoryKiB: "65536" }, "safe range"],
      [{ parallelism: 4 }, "doesn’t support"],
      [{ name: "argon2i" }, "doesn’t support"],
      [{ name: "scrypt" }, "doesn’t support"],
      [{ salt: encodeBase64(new Uint8Array(8)) }, "damaged"],
      [{ salt: encodeBase64(new Uint8Array(65)) }, "damaged"],
      [{ extra: true }, "doesn’t support"],
    ] as const)
      expect(
        () => validateKdf({ ...base, ...change }),
        JSON.stringify(change),
      ).toThrow(message);
    // The largest allowed cost is accepted: files can be made stronger later.
    expect(
      validateKdf({ ...base, memoryKiB: KDF_LIMITS.maxMemoryKiB, passes: 4 }),
    ).toMatchObject({ memoryKiB: KDF_LIMITS.maxMemoryKiB, passes: 4 });
  });
});

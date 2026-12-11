import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PASSKEY_UNLOCK_VERSION,
  PasskeyCancelledError,
  PasskeyMismatchError,
  PasskeyUnsupportedError,
  createPasskey,
  newPasskeyPrf,
  wrapForPasskey,
  passkeyMethod,
  passkeySupported,
  passkeyVaultKey,
  resetPasskeySupport,
  unwrapWithPrf,
  validatePasskeyUnlock,
  wrapWithPrf,
} from "./passkey-unlock";
import { fakePasskeys } from "../test-support/fake-passkey";

const ACCOUNT = "0x00000000000000000000000000000000000000a1";
const bytes = (fill: number, length = 32) => new Uint8Array(length).fill(fill);
/** As the app does: the passkey from a tap, its PRF (at creation or a sign-in), the wrap. */
async function makePasskey(raw: Uint8Array) {
  const made = await createPasskey({ id: ACCOUNT, name: "Savings" });
  return wrapForPasskey(made, await newPasskeyPrf(made), raw);
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetPasskeySupport();
});

describe("the wrap", () => {
  it("unwraps with the same PRF output, for the same account only", async () => {
    const raw = crypto.getRandomValues(new Uint8Array(32));
    const saved = await wrapWithPrf(bytes(7), raw, ACCOUNT, "AQID", bytes(9));
    expect(saved.version).toBe(PASSKEY_UNLOCK_VERSION);
    expect(Object.keys(saved).sort()).toEqual([
      "credentialId",
      "salt",
      "version",
      "wrappedKey",
    ]);
    // Only the wrap is kept: never the key or the PRF output.
    expect(JSON.stringify(saved)).not.toContain(
      btoa(String.fromCharCode(...raw)),
    );
    expect(await unwrapWithPrf(bytes(7), saved, ACCOUNT)).toEqual(raw);
    await expect(
      unwrapWithPrf(bytes(8), saved, ACCOUNT),
    ).rejects.toBeInstanceOf(PasskeyMismatchError);
    await expect(
      unwrapWithPrf(bytes(7), saved, ACCOUNT.replace("a1", "a2")),
    ).rejects.toBeInstanceOf(PasskeyMismatchError);
    // The credential is bound in: a wrap moved under another passkey's id fails.
    await expect(
      unwrapWithPrf(bytes(7), { ...saved, credentialId: "AQIE" }, ACCOUNT),
    ).rejects.toBeInstanceOf(PasskeyMismatchError);
  });

  it("refuses other versions and shapes, and a PRF output of the wrong size", async () => {
    const saved = await wrapWithPrf(
      bytes(1),
      bytes(2),
      ACCOUNT,
      "AQID",
      bytes(3),
    );
    expect(validatePasskeyUnlock(JSON.parse(JSON.stringify(saved)))).toEqual(
      saved,
    );
    for (const value of [
      { ...saved, version: 2 },
      { ...saved, version: undefined },
      { ...saved, rpId: "app.example" },
      { ...saved, salt: btoa("short") },
      { ...saved, wrappedKey: { ...saved.wrappedKey, extra: 1 } },
      null,
      "passkey",
    ])
      expect(() => validatePasskeyUnlock(value)).toThrow("Unsupported");
    await expect(
      wrapWithPrf(bytes(1, 16), bytes(2), ACCOUNT, "AQID", bytes(3)),
    ).rejects.toBeInstanceOf(PasskeyUnsupportedError);
  });
});

describe("the browser ceremony", () => {
  it("creates a passkey whose PRF wraps the key, and unlocks with it", async () => {
    for (const prfAtCreate of [false, true]) {
      const device = fakePasskeys({ prfAtCreate });
      expect(await passkeySupported()).toBe(true);
      const raw = crypto.getRandomValues(new Uint8Array(32));
      const saved = await makePasskey(raw);
      expect(device.created).toBe(1);
      // Without PRF at creation, a sign-in with the new passkey reads it.
      expect(device.asserted).toBe(prfAtCreate ? 0 : 1);
      expect(await passkeyVaultKey(ACCOUNT, saved)).toEqual(raw);
      device.cancelNext = true;
      await expect(passkeyVaultKey(ACCOUNT, saved)).rejects.toBeInstanceOf(
        PasskeyCancelledError,
      );
      vi.unstubAllGlobals();
      resetPasskeySupport();
    }
  });

  it("without PRF: hidden where the browser says so, and a new passkey is forgotten", async () => {
    const device = fakePasskeys({ prf: false });
    expect(await passkeySupported()).toBe(false);
    await expect(makePasskey(bytes(4))).rejects.toBeInstanceOf(
      PasskeyUnsupportedError,
    );
    expect(device.created).toBe(1);
    expect(device.forgotten).toHaveLength(1);
    // An authenticator that doesn't say: the sign-in after creation finds no PRF.
    const silent = fakePasskeys({ prf: false, silent: true });
    const made = await createPasskey({ id: ACCOUNT, name: "Savings" });
    await expect(newPasskeyPrf(made)).rejects.toBeInstanceOf(
      PasskeyUnsupportedError,
    );
    expect(silent.asserted).toBe(1);
  });

  it("not on an IP address, in a frame, or without WebAuthn", async () => {
    fakePasskeys({ hostname: "127.0.0.1" });
    expect(await passkeySupported()).toBe(false);
    vi.unstubAllGlobals();
    resetPasskeySupport();
    expect(await passkeySupported()).toBe(false);
  });

  it("names the platform's unlock", () => {
    const iphone =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15";
    const mac =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15";
    expect(passkeyMethod(iphone)).toBe("Face ID");
    expect(passkeyMethod(mac, 5)).toBe("Face ID");
    expect(passkeyMethod(mac, 0)).toBe("Touch ID");
    expect(passkeyMethod("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe(
      "Windows Hello",
    );
    expect(passkeyMethod("Mozilla/5.0 (Linux; Android 15)")).toBeNull();
  });
});

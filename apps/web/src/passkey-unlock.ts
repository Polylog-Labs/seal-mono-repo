/**
 * Passkey unlock: Face ID, Touch ID, Windows Hello or an Android screen lock opens this browser's
 * copy of an account. A mobile signup may use this as the only local unlock method.
 *
 * A discoverable, user-verifying platform passkey for this site (RP ID = the page's hostname)
 * evaluates the WebAuthn PRF extension (CTAP hmac-secret) on a random 32-byte salt kept with the
 * account. Its 32-byte output, through HKDF-SHA256, gives an AES-256-GCM key that wraps the same
 * vault key. The passkey part of the access record keeps only that wrap:
 *
 *   { version: 1, credentialId: <base64 rawId>, salt: <base64, 32 bytes>,
 *     wrappedKey: { iv: <base64, 12 bytes>, ciphertext: <base64, 48 bytes> } }
 *
 *   key = HKDF-SHA256(PRF(salt), salt "seal.passkey-unlock", info "seal.passkey-unlock|vault|<id>")
 *   AAD = UTF-8 JSON { format: "seal-passkey-unlock", version: 1, account: <id>, credentialId }
 *
 * The 24 words are never derived from or kept by the passkey. No assertion, PRF output or key
 * leaves the browser; there is no server to check the signature, so the PRF output is the secret.
 *
 * The SEAL app's pages aren't a website a passkey could name. There the same 32 bytes come from
 * the Keychain: HMAC-SHA256 of the salt under a random secret that only Face ID or Touch ID
 * releases (apps/native/keychain), and the "credential id" names that secret. The access record,
 * the wrap and every flow built on them are the same, so a passkey-only account (version 3) is
 * a Face ID or Touch ID only account in the app.
 */
import { appShell } from "./platform/shell";
import { en, t } from "../../shared/i18n/core";
import { decodeBase64, encodeBase64, type SealedBytes } from "./account-file";

export const PASSKEY_UNLOCK_VERSION = 1;
const FORMAT = "seal-passkey-unlock";
const SALT_BYTES = 32;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const TIMEOUT_MS = 120_000;
const encoder = new TextEncoder();

/** What the access record keeps for passkey unlock (private-account.ts). */
export interface PasskeyUnlock {
  version: typeof PASSKEY_UNLOCK_VERSION;
  credentialId: string;
  salt: string;
  wrappedKey: SealedBytes;
}

/** The passkey couldn't give the encryption key (no PRF): nothing was turned on. */
export class PasskeyUnsupportedError extends Error {
  constructor(
    message = appShell
      ? en(
          "Face ID or Touch ID isn’t available on this device right now. Turn it on in the device’s settings, or use a password instead.",
        )
      : en(
          "This browser’s passkeys can’t protect an encryption key, so passkey unlock isn’t available here. Your device password still unlocks the account.",
        ),
  ) {
    super(message);
    this.name = "PasskeyUnsupportedError";
  }
}
/** The person cancelled the prompt, or it timed out. */
export class PasskeyCancelledError extends Error {
  constructor() {
    super(
      appShell
        ? en("Face ID or Touch ID was cancelled. Nothing was changed.")
        : en("The passkey prompt was closed. Nothing was changed."),
    );
    this.name = "PasskeyCancelledError";
  }
}
/** The passkey answered, but its key doesn't open this account (replaced, or another passkey). */
export class PasskeyMismatchError extends Error {
  constructor() {
    super(
      appShell
        ? en(
            "Face ID or Touch ID no longer opens this account: the faces or fingerprints on this device changed. Unlock with your password or your 24 recovery words, then turn it on again in Settings.",
          )
        : en(
            "This passkey no longer opens this account. Unlock with your device password, then turn passkey unlock on again in Settings.",
          ),
    );
    this.name = "PasskeyMismatchError";
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Reads a saved passkey wrap; an unknown version or shape is refused, never guessed at. */
export function validatePasskeyUnlock(value: unknown): PasskeyUnlock {
  const sealed = isRecord(value) ? value.wrappedKey : undefined;
  try {
    if (
      !isRecord(value) ||
      value.version !== PASSKEY_UNLOCK_VERSION ||
      Object.keys(value).sort().join() !==
        "credentialId,salt,version,wrappedKey" ||
      !isRecord(sealed) ||
      Object.keys(sealed).sort().join() !== "ciphertext,iv"
    )
      throw new Error();
    decodeBase64(value.credentialId, 1, 1023);
    decodeBase64(value.salt, SALT_BYTES);
    decodeBase64(sealed.iv, IV_BYTES);
    decodeBase64(sealed.ciphertext, KEY_BYTES + TAG_BYTES);
  } catch {
    throw new Error("Unsupported saved passkey unlock.");
  }
  const saved = value as Record<string, string>;
  const wrap = sealed as Record<string, string>;
  return {
    version: PASSKEY_UNLOCK_VERSION,
    credentialId: saved.credentialId,
    salt: saved.salt,
    wrappedKey: { iv: wrap.iv, ciphertext: wrap.ciphertext },
  };
}

const aad = (account: string, credentialId: string) =>
  encoder.encode(
    JSON.stringify({
      format: FORMAT,
      version: PASSKEY_UNLOCK_VERSION,
      account,
      credentialId,
    }),
  );

/** The AES-GCM key a 32-byte PRF output gives for `account`. */
async function prfKey(prf: Uint8Array, account: string) {
  if (prf.length !== 32) throw new PasskeyUnsupportedError();
  const material = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(prf),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: encoder.encode(FORMAT),
      info: encoder.encode(`${FORMAT}|vault|${account}`),
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** Wraps `raw`, the account's vault key, under a PRF output. Pure: unit-tested without a browser. */
export async function wrapWithPrf(
  prf: Uint8Array,
  raw: Uint8Array,
  account: string,
  credentialId: string,
  salt: Uint8Array,
): Promise<PasskeyUnlock> {
  if (raw.length !== KEY_BYTES) throw new Error("Invalid vault key.");
  if (salt.length !== SALT_BYTES) throw new Error("Invalid passkey salt.");
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad(account, credentialId) },
    await prfKey(prf, account),
    new Uint8Array(raw),
  );
  return validatePasskeyUnlock({
    version: PASSKEY_UNLOCK_VERSION,
    credentialId,
    salt: encodeBase64(salt),
    wrappedKey: {
      iv: encodeBase64(iv),
      ciphertext: encodeBase64(new Uint8Array(ciphertext)),
    },
  });
}

/** The vault key from a PRF output. The caller zeroes it. A wrong key: `PasskeyMismatchError`. */
export async function unwrapWithPrf(
  prf: Uint8Array,
  saved: PasskeyUnlock,
  account: string,
): Promise<Uint8Array> {
  const access = validatePasskeyUnlock(saved);
  const key = await prfKey(prf, account);
  try {
    return new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: decodeBase64(access.wrappedKey.iv, IV_BYTES),
          additionalData: aad(account, access.credentialId),
        },
        key,
        decodeBase64(access.wrappedKey.ciphertext, KEY_BYTES + TAG_BYTES),
      ),
    );
  } catch (error) {
    if (error instanceof Error && error.name === "OperationError")
      throw new PasskeyMismatchError();
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// The browser side.

/** The name people know this device's passkey by: "Face ID" on an iPhone, say. */
export type PasskeyMethod =
  | "Face ID"
  | "Touch ID"
  | "Optic ID"
  | "Windows Hello"
  | null;
/** The SEAL app: what the device said it has (passkeySupported asks), once it has. */
let appBiometrics:
  | { method: PasskeyMethod; ready: boolean; protected: boolean }
  | undefined;
export function passkeyMethod(
  agent = globalThis.navigator?.userAgent ?? "",
  touch = globalThis.navigator?.maxTouchPoints ?? 0,
): PasskeyMethod {
  if (appShell) return appBiometrics?.method ?? null;
  // iPadOS reports itself as a Mac; a Mac has no touch screen.
  if (/iPhone|iPad|iPod/.test(agent) || (/Macintosh/.test(agent) && touch > 1))
    return "Face ID";
  if (/Macintosh/.test(agent)) return "Touch ID";
  if (/Windows/.test(agent)) return "Windows Hello";
  return null;
}

/**
 * The page can make a passkey for its own hostname (not an IP address, not in a frame). Never in
 * the SEAL app: its page is served from inside the app, not from a website a passkey could name.
 */
function usableOrigin() {
  if (
    appShell ||
    typeof window === "undefined" ||
    !globalThis.isSecureContext ||
    !globalThis.PublicKeyCredential ||
    !navigator.credentials ||
    window.top !== window.self
  )
    return false;
  const host = location.hostname;
  return !/^[\d.]+$/.test(host) && !host.includes(":") && !host.startsWith("[");
}

type Capabilities = Record<string, boolean | undefined>;
let support: Promise<boolean> | undefined;
/**
 * True where passkey unlock can work: a platform authenticator that verifies the person, and PRF
 * where the browser says (`getClientCapabilities`). Browsers that don't say are checked when the
 * passkey is made.
 */
export async function passkeySupported(existing = false): Promise<boolean> {
  if (import.meta.env.VITE_SHELL === "app") {
    try {
      appBiometrics = await (
        await import("./platform/native")
      ).biometricStatus(true);
      return appBiometrics.ready && (existing || appBiometrics.protected);
    } catch {
      return false;
    }
  }
  support ??= (async () => {
    if (!usableOrigin()) return false;
    const credential = PublicKeyCredential as typeof PublicKeyCredential & {
      getClientCapabilities?: () => Promise<Capabilities>;
    };
    try {
      const capabilities = await credential.getClientCapabilities?.();
      if (
        capabilities?.["extension:prf"] === false ||
        capabilities?.userVerifyingPlatformAuthenticator === false
      )
        return false;
      return await credential.isUserVerifyingPlatformAuthenticatorAvailable();
    } catch {
      return false;
    }
  })();
  return support;
}
/** Tests and a changed authenticator: ask the browser again. */
export function resetPasskeySupport() {
  support = undefined;
}

interface PrfResults {
  enabled?: boolean;
  results?: { first?: BufferSource };
}
const prfOf = (credential: PublicKeyCredential) => {
  const first = (credential.getClientExtensionResults() as { prf?: PrfResults })
    .prf?.results?.first;
  if (!first) return undefined;
  const bytes =
    first instanceof ArrayBuffer
      ? new Uint8Array(first.slice(0))
      : new Uint8Array(
          first.buffer.slice(
            first.byteOffset,
            first.byteOffset + first.byteLength,
          ),
        );
  return bytes.length === 32 ? bytes : undefined;
};
const prfInput = (salt: Uint8Array) =>
  ({ prf: { eval: { first: salt } } }) as AuthenticationExtensionsClientInputs;

/** A closed prompt is the person's choice, not a failure. */
function ceremonyError(error: unknown): never {
  if (
    error instanceof DOMException &&
    (error.name === "NotAllowedError" || error.name === "AbortError")
  )
    throw new PasskeyCancelledError();
  throw error;
}

/**
 * The SEAL app's Face ID or Touch ID, as a passkey ceremony would end: its 32 bytes, or the
 * passkey errors (cancelled, changed, unavailable).
 */
async function appBiometric(
  run: (native: typeof import("./platform/native")) => Promise<Uint8Array>,
) {
  const native = await import("./platform/native");
  try {
    return await run(native);
  } catch (error) {
    const failure = native.biometricFailure(error);
    if (failure === "cancelled") throw new PasskeyCancelledError();
    if (failure === "missing") throw new PasskeyMismatchError();
    if (failure === "unavailable") throw new PasskeyUnsupportedError();
    throw error;
  }
}

/** Asks the platform to drop a passkey SEAL no longer uses, where it can. Never fails. */
export async function forgetPasskeyCredential(credentialId: string) {
  if (import.meta.env.VITE_SHELL === "app") {
    const native = await import("./platform/native");
    return native.biometricForget(credentialId).catch(() => {});
  }
  const signal = (
    globalThis.PublicKeyCredential as unknown as {
      signalUnknownCredential?: (options: {
        rpId: string;
        credentialId: string;
      }) => Promise<void>;
    }
  )?.signalUnknownCredential;
  if (!signal) return;
  // The Signal API takes base64url.
  const url = credentialId
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
  await signal
    .call(PublicKeyCredential, { rpId: location.hostname, credentialId: url })
    .catch(() => {});
}

/** One verified sign-in with the account's passkey: its PRF output on `salt`. */
async function assertPrf(credentialId: string, salt: Uint8Array) {
  if (import.meta.env.VITE_SHELL === "app")
    // Completes "SEAL is trying to …" in the Touch ID prompt.
    return appBiometric((native) =>
      native.biometricUnlock(credentialId, salt, t("unlock your account")),
    );
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.get({
      publicKey: {
        challenge,
        rpId: location.hostname,
        userVerification: "required",
        timeout: TIMEOUT_MS,
        allowCredentials: [
          {
            type: "public-key",
            id: decodeBase64(credentialId, 1, 1023),
            transports: ["internal"],
          },
        ],
        extensions: prfInput(salt),
      },
    });
  } catch (error) {
    ceremonyError(error);
  }
  if (!credential || credential.type !== "public-key")
    throw new PasskeyCancelledError();
  const result = credential as PublicKeyCredential;
  if (encodeBase64(new Uint8Array(result.rawId)) !== credentialId)
    throw new PasskeyMismatchError();
  return prfOf(result);
}

/** A passkey just made for an account, before its key is wrapped and saved. */
export interface RegisteredPasskey {
  credentialId: string;
  salt: Uint8Array;
  /** Its PRF output, where the authenticator gave it at creation. The caller zeroes it. */
  prf?: Uint8Array;
}

export interface NewPasskey extends RegisteredPasskey {
  account: string;
}

export async function createPasskey(account: {
  id: string;
  name: string;
}): Promise<NewPasskey> {
  return { ...(await registerPasskey(account.name)), account: account.id };
}

/**
 * Makes the account's passkey. Call it straight from a tap: Safari allows the prompt only within
 * a moment of one, so nothing slow (Argon2id, storage) may run first. Where the authenticator
 * says it has no PRF, the passkey is forgotten and `PasskeyUnsupportedError` thrown.
 */
export async function registerPasskey(
  name: string,
): Promise<RegisteredPasskey> {
  if (import.meta.env.VITE_SHELL === "app") {
    // A new Keychain secret, opened once with Face ID or Touch ID before anything relies on it.
    const credentialId = encodeBase64(
      crypto.getRandomValues(new Uint8Array(16)),
    );
    const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
    const prf = await appBiometric((native) =>
      native.biometricCreate(
        credentialId,
        salt,
        t("turn on {method} for your account", {
          method: passkeyMethod() ?? "Face ID",
        }),
      ),
    );
    return { credentialId, salt, prf };
  }
  if (!usableOrigin()) throw new PasskeyUnsupportedError();
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.create({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rp: { id: location.hostname, name: "SEAL" },
        user: {
          // Random: the passkey names the account, never its address or keys.
          id: crypto.getRandomValues(new Uint8Array(16)),
          name: `SEAL · ${name}`,
          displayName: name,
        },
        pubKeyCredParams: [
          { type: "public-key", alg: -7 },
          { type: "public-key", alg: -257 },
        ],
        authenticatorSelection: {
          authenticatorAttachment: "platform",
          residentKey: "required",
          requireResidentKey: true,
          userVerification: "required",
        },
        attestation: "none",
        timeout: TIMEOUT_MS,
        extensions: prfInput(salt),
      },
    });
  } catch (error) {
    ceremonyError(error);
  }
  if (!credential || credential.type !== "public-key")
    throw new PasskeyCancelledError();
  const made = credential as PublicKeyCredential;
  const credentialId = encodeBase64(new Uint8Array(made.rawId));
  const extension = (made.getClientExtensionResults() as { prf?: PrfResults })
    .prf;
  const prf = prfOf(made);
  if (!prf && extension?.enabled === false) {
    await forgetPasskeyCredential(credentialId);
    throw new PasskeyUnsupportedError();
  }
  return { credentialId, salt, prf };
}

/**
 * The PRF output of a passkey made without one at creation (most authenticators only say
 * `enabled`, some say nothing): one sign-in with it. None: `PasskeyUnsupportedError`.
 */
export async function newPasskeyPrf(made: RegisteredPasskey) {
  if (made.prf) return made.prf;
  const prf = await assertPrf(made.credentialId, made.salt);
  if (!prf) throw new PasskeyUnsupportedError();
  return prf;
}

/** The access record's passkey part for a new passkey. The caller zeroes `raw` and `prf`. */
export function wrapForPasskey(
  made: NewPasskey,
  prf: Uint8Array,
  raw: Uint8Array,
) {
  return wrapWithPrf(prf, raw, made.account, made.credentialId, made.salt);
}

/**
 * The vault key, after Face ID or the like. The caller zeroes it. Call it straight from a tap,
 * with the saved passkey already read: the prompt is the first thing it awaits.
 */
export async function passkeyVaultKey(
  account: string,
  saved: PasskeyUnlock,
): Promise<Uint8Array> {
  const access = validatePasskeyUnlock(saved);
  const prf = await assertPrf(
    access.credentialId,
    decodeBase64(access.salt, SALT_BYTES),
  );
  if (!prf) throw new PasskeyUnsupportedError();
  try {
    return await unwrapWithPrf(prf, access, account);
  } finally {
    prf.fill(0);
  }
}

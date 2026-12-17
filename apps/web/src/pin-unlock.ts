import { en, t } from "../../shared/i18n/core";
import { decodeBase64, encodeBase64 } from "./account-file";
import {
  forgetPasskeyCredential,
  registerPasskey,
  unwrapWithPrf,
  wrapWithPrf,
  type PasskeyUnlock,
} from "./passkey-unlock";
import { iPhoneApp } from "./platform/shell";

export interface PinSetup {
  pin: string;
  biometrics: boolean;
}

/** Separate device credentials wrap the same key. Neither goes in an account file. */
export interface PinAccess {
  version: 4;
  password?: never;
  pin: PasskeyUnlock;
  passkey?: PasskeyUnlock;
}

export class PinRetryError extends Error {
  constructor(readonly seconds: number) {
    super(
      seconds
        ? t("Too many attempts. Try again in {seconds} seconds.", { seconds })
        : en("Incorrect PIN. Try again."),
    );
  }
}

async function pinOutput(
  command: "pin_create" | "pin_unlock",
  id: string,
  pin: string,
  salt: Uint8Array,
) {
  if (
    import.meta.env.VITE_SHELL === "app" &&
    iPhoneApp() &&
    /^[0-9]{6}$/.test(pin)
  ) {
    const native = await import("./platform/native");
    try {
      return await native.pinOutput(command, id, pin, salt);
    } catch (failure) {
      const retry =
        failure instanceof Error && /^pin-retry:(\d+)$/.exec(failure.message);
      if (retry) throw new PinRetryError(Number(retry[1]));
    }
  }
  throw new Error(
    command === "pin_create"
      ? en(
          "Couldn’t save your PIN. Check that your iPhone has a passcode and try again.",
        )
      : en(
          "PIN unlock is unavailable. Restore with your recovery file or 24 words.",
        ),
  );
}

export async function forgetPin(id: string) {
  if (import.meta.env.VITE_SHELL === "app") {
    const native = await import("./platform/native");
    await native.pinForget(id);
  }
}

export async function pinVaultKey(
  id: string,
  saved: PasskeyUnlock,
  pin: string,
) {
  const prf = await pinOutput(
    "pin_unlock",
    saved.credentialId,
    pin,
    decodeBase64(saved.salt, 32),
  );
  try {
    return await unwrapWithPrf(prf, saved, id);
  } finally {
    prf.fill(0);
  }
}

/** Own the new Keychain items until storage commits. If any step fails the
 * previous unlock still works and no new credential is retained. */
export async function withPinAccess<T>(
  id: string,
  name: string,
  raw: Uint8Array,
  setup: PinSetup,
  commit: (access: PinAccess) => Promise<T>,
  keep?: PasskeyUnlock,
) {
  const credentialId = encodeBase64(crypto.getRandomValues(new Uint8Array(16)));
  const salt = crypto.getRandomValues(new Uint8Array(32));
  const prf = await pinOutput("pin_create", credentialId, setup.pin, salt);
  let created: string | undefined;
  try {
    const pin = await wrapWithPrf(prf, raw, id, credentialId, salt);
    prf.fill(0);
    let passkey = setup.biometrics ? keep : undefined;
    if (setup.biometrics && !passkey) {
      const made = await registerPasskey(name);
      created = made.credentialId;
      if (!made.prf) throw new Error(en("Biometric unlock is unavailable."));
      try {
        passkey = await wrapWithPrf(made.prf, raw, id, created, made.salt);
      } finally {
        made.prf.fill(0);
      }
    }
    return await commit({ version: 4, pin, passkey });
  } catch (failure) {
    await forgetPin(credentialId).catch(() => {});
    if (created) await forgetPasskeyCredential(created);
    throw failure;
  } finally {
    prf.fill(0);
  }
}

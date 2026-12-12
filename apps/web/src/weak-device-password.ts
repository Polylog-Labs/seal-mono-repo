import { useEffect, useState } from "react";
import type { AccountKdf } from "./account-file";
import { heldDeviceKey } from "./account-session";
import { passwordStrength } from "./password-strength";

/**
 * A device password that is easy to guess keeps working, whether chosen before the strength check
 * (issue #336) or since, despite its warning; once it is typed or chosen
 * here, SEAL offers to change it. What is noted is only the salt of the key that password derives,
 * in this page's memory: nothing about the password is saved, so a copy of this browser's data
 * doesn't say which device passwords are weak. The prompt shows while that key is the one held,
 * and goes once the password changes (a new key) or the account locks.
 */
let weakSalt: string | null = null;
const listeners = new Set<() => void>();

/** Call where the device password was just typed and opened something under `kdf`. */
export function noteDevicePassword(password: string, kdf: AccountKdf) {
  if (!passwordStrength(password).strong) weakSalt = kdf.salt;
  else if (weakSalt === kdf.salt) weakSalt = null;
  for (const listener of [...listeners]) listener();
}

/** True while the held device password's key came from a password that is easy to guess. */
export function weakDevicePassword() {
  return weakSalt !== null && heldDeviceKey()?.kdf.salt === weakSalt;
}

/**
 * Whether the held key came from a weak password and `password`, which just opened an account
 * under a key of its own, is strong: moving that account under the held key would weaken it.
 */
export function heldKeyIsWeaker(password: string) {
  return weakDevicePassword() && passwordStrength(password).strong;
}

/** `weakDevicePassword()`, re-read when a password is noted. */
export function useWeakDevicePassword() {
  const [, setVersion] = useState(0);
  useEffect(() => {
    const listener = () => setVersion((version) => version + 1);
    listeners.add(listener);
    return () => void listeners.delete(listener);
  }, []);
  return weakDevicePassword();
}

/**
 * The SEAL app's native commands (apps/native/src-tauri/src/lib.rs). Only an app build imports
 * this module (`appShell`, platform/shell.ts); the website never loads it.
 */
import "./ios.css";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { StarkProofKind } from "../stark-prover";

export type OpenedPayment = { id: number; text: string | null };

/** Subscribe first, then check for an attachment delivered before the web view was ready.
 * Acknowledge a document by id only after handling it. No path ever crosses this bridge. */
export function watchPaymentFiles(
  show: (payment: OpenedPayment | null) => void,
) {
  let live = true;
  let stop: (() => void) | undefined;
  let pending = Promise.resolve();
  function read(received?: number) {
    pending = pending
      .then(async () => {
        if (!live && received === undefined) return;
        const file = await call<OpenedPayment | null>("payment_file", {
          received: received ?? null,
        });
        if (live) show(file);
      })
      .catch(() => {
        // Older native hosts do not expose the document inbox.
      });
    return pending;
  }
  void listen("seal-payment-ready", () => {
    void read();
  }).then(
    (unlisten) => {
      if (!live) return unlisten();
      stop = unlisten;
      void read();
    },
    () => {
      void read();
    },
  );
  return {
    received: (id: number) => read(id),
    close: () => {
      live = false;
      stop?.();
    },
  };
}

/** A null code only checks for an installed desktop client. */
export const telegramPayment = (code: string | null) =>
  call<boolean>("telegram_payment", { code });

type FileExport = {
  url: string;
  status: "completed" | "cancelled" | "failed";
};

/** Listen before starting the download. Simultaneous exports have different
 * object URLs even when both files have the same name. */
export async function exportFile(url: string, start: () => void) {
  let timer: number | undefined;
  let finish!: (status: FileExport["status"]) => void;
  const result = new Promise<FileExport["status"]>((resolve) => {
    finish = resolve;
  });
  const stop = await listen<FileExport>("seal-export", ({ payload }) => {
    if (payload.url === url) finish(payload.status);
  });
  try {
    timer = window.setTimeout(() => finish("failed"), 5 * 60_000);
    start();
    return await result;
  } finally {
    window.clearTimeout(timer);
    stop();
  }
}

/** A natively proved and checked proof: the browser prover's result, its time and threads. */
export interface NativeProof<R> {
  result: R;
  ms: number;
  threads: number;
}

/** The native side: its cores and platform. */
export interface NativeInfo {
  threads: number;
  os: string;
  arch: string;
  version: string;
}

/** A command's error arrives as its message; give the page an `Error`, as a worker's would. */
async function call<T>(command: string, args?: Record<string, unknown>) {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    throw error instanceof Error
      ? error
      : new Error(typeof error === "string" ? error : String(error));
  }
}

/**
 * The clipboard's text, read by the app (the clipboard plugin, read only): the web view's own read
 * asks for a second, system Paste click. Only a Paste button the person pressed calls it.
 */
export function readClipboardText() {
  return call<string>("plugin:clipboard-manager|read_text");
}

/**
 * Proves a witness JSON text natively (seal_app_core::prove: the browser prover's own functions,
 * then the verifier the proof worker uses). Rejects rather than return a proof that fails it.
 */
export function proveNatively<R>(
  kind: StarkProofKind,
  witness: string,
): Promise<NativeProof<R>> {
  return call<NativeProof<R>>("prove", { kind, witness });
}

let info: Promise<NativeInfo> | undefined;
export function nativeInfo(): Promise<NativeInfo> {
  return (info ??= call<NativeInfo>("native_info"));
}

/** Signal the initial paint once, without sending any account state. */
export function firstFrame() {
  return call<void>("first_frame");
}

/** iOS only. The caller resolves the platform before the gesture starts. */
export function refreshFeedback(intensity: number) {
  return call<void>("refresh_feedback", { intensity });
}

/** Opens an http(s) URL in the system browser (tauri-plugin-opener; the capability allows https). */
export function openOutside(url: string): Promise<void> {
  return call<void>("plugin:opener|open_url", { url });
}

const external = (href: string) => {
  const url = new URL(href, location.href);
  return /^https?:$/.test(url.protocol) && url.origin !== location.origin
    ? url
    : undefined;
};

/**
 * Links to other sites open in the system browser, never in the app's window: a click on one
 * (after the page's own handlers), and `window.open`. The shell's navigation guard
 * (src-tauri/src/lib.rs) refuses every other way off the app's own pages.
 */
export function openLinksOutside(doc: Document = document) {
  doc.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0) return;
    const anchor = (event.target as Element | null)?.closest?.("a[href]");
    if (
      !(anchor instanceof HTMLAnchorElement) ||
      anchor.hasAttribute("download")
    )
      return;
    const url = external(anchor.href);
    if (!url) return;
    event.preventDefault();
    void openOutside(url.href).catch(() => {});
  });
  window.open = ((target?: string | URL) => {
    const url = target === undefined ? undefined : external(String(target));
    if (url) void openOutside(url.href).catch(() => {});
    return null;
  }) as typeof window.open;
}

// ---------------------------------------------------------------------------------------------
// Face ID and Touch ID (apps/native/keychain): a Keychain secret only biometrics release.

export interface NativeBiometrics {
  /** "Face ID", "Touch ID" or "Optic ID"; null without the hardware. */
  method: "Face ID" | "Touch ID" | "Optic ID" | null;
  /** Enrolled and usable now. */
  ready: boolean;
  /** Enrollment can create a device-only, biometry-protected Keychain item. */
  protected: boolean;
}

let biometrics: NativeBiometrics | undefined;
/** What this device offers. Asked once per launch; `fresh` asks again (Settings changed). */
export async function biometricStatus(fresh = false) {
  if (!biometrics || fresh)
    biometrics = await call<NativeBiometrics>("biometric_status");
  return biometrics;
}
/** The last answer, for labels drawn before it is known again. */
export const knownBiometrics = () => biometrics;

/** Why a biometric command failed, from its error's first word (seal_app_keychain::Error). */
export type BiometricFailure =
  | "cancelled"
  | "missing"
  | "unavailable"
  | "failed";
export function biometricFailure(error: unknown): BiometricFailure {
  const word = (error instanceof Error ? error.message : "").split(/[: ]/)[0];
  return word === "cancelled" || word === "missing" || word === "unavailable"
    ? word
    : "failed";
}

/** Makes the unlock secret `id` (one Face ID or Touch ID). Its output on `salt`. */
export async function biometricCreate(
  id: string,
  salt: Uint8Array,
  reason: string,
) {
  const out = await call<number[]>("biometric_create", {
    id,
    salt: Array.from(salt),
    reason,
  });
  return new Uint8Array(out);
}

/** After Face ID or Touch ID: the unlock secret's output on `salt`. */
export async function biometricUnlock(
  id: string,
  salt: Uint8Array,
  reason: string,
) {
  const out = await call<number[]>("biometric_unlock", {
    id,
    salt: Array.from(salt),
    reason,
  });
  return new Uint8Array(out);
}

/** A native PIN check returns only the account wrapping material. */
export async function pinOutput(
  command: "pin_create" | "pin_unlock",
  id: string,
  pin: string,
  salt: Uint8Array,
) {
  const out = await call<number[]>(command, {
    id,
    pin,
    salt: Array.from(salt),
  });
  try {
    if (out.length !== 32) throw new Error("Invalid native PIN response");
    return new Uint8Array(out);
  } finally {
    out.fill(0);
  }
}

export const pinForget = (id: string) => call<void>("pin_forget", { id });

export function biometricForget(id: string) {
  return call<void>("biometric_forget", { id });
}

// ---------------------------------------------------------------------------------------------
// The account copies the app keeps in its own data folder (account-folder-backup.ts).

/** The names of the account copies the app holds, newest first. */
export function accountCopies() {
  return call<string[]>("account_copies");
}

/**
 * The app's data folder as a folder-backup handle: `writeFolderBackup` saves each generation of
 * an account's encrypted file there, as it does to a folder chosen on the website.
 */
export const appFolder = {
  kind: "directory" as const,
  name: "SEAL",
  async getFileHandle(name: string) {
    return {
      async getFile() {
        const text = await call<string | null>("account_copy_read", { name });
        return { text: async () => text ?? "" };
      },
      async createWritable() {
        let data = "";
        return {
          async write(text: string) {
            data += text;
          },
          async close() {
            await call<void>("account_copy_write", { name, text: data });
          },
          async abort() {
            data = "";
          },
        };
      },
    };
  },
};

/** Deletes one account's copies (`id`, its 0x address), or every account's. */
export function forgetAccountCopies(id?: string, includeLegacy = true) {
  return call<void>("account_copies_forget", {
    account: id === undefined ? null : id.slice(2).toLowerCase(),
    includeLegacy,
  });
}

/** Builds before 0.1.0 used only the first four bytes of the ID. */
function readLegacyCopyName(name: string, id: string) {
  return name
    .toLowerCase()
    .startsWith(`seal-account-${id.slice(2, 10).toLowerCase()}-`);
}

/** The newest `limit` copies of one account (`id`, its 0x address), as text, for a restore. */
export async function readAccountCopies(id: string, limit = 3) {
  const prefix = `seal-account-${id.slice(2).toLowerCase()}-`;
  const names = (await accountCopies())
    .filter(
      (name) =>
        name.toLowerCase().startsWith(prefix) || readLegacyCopyName(name, id),
    )
    .slice(0, limit);
  const texts: string[] = [];
  for (const name of names) {
    const text = await call<string | null>("account_copy_read", { name });
    if (text) texts.push(text);
  }
  return texts;
}

import { mockIPC } from "@tauri-apps/api/mocks";
import { emit, listen } from "@tauri-apps/api/event";

// The same JS bridge used by the app, with synthetic account storage and no
// access to the real clipboard, Keychain, camera or native files.
type Action = { onmessage: (id: string) => void };
const actions = new Map<string, Action>();
const copies = new Map<string, string>();
const device = document.documentElement.dataset;
// Only synthetic payment documents enter this mocked inbox.
let sequence = 0;
const documents: { id: number; text: string | null }[] = [];
const cold = sessionStorage.getItem("fixture-attachment");
if (cold) {
  documents.push({ id: ++sequence, text: cold });
  sessionStorage.removeItem("fixture-attachment");
}
window.addEventListener("mock-payment", (event) => {
  documents.push({
    id: ++sequence,
    text: (event as CustomEvent<string | null>).detail,
  });
  void emit("seal-payment-ready");
});
// Resolve the same object URL as the native sheet. Do not save a test PDF
// (which contains synthetic recovery words) in the browser's downloads.
document.addEventListener("click", (event) => {
  const link = event.target;
  if (
    !(
      link instanceof HTMLAnchorElement &&
      link.download &&
      link.protocol === "blob:"
    )
  )
    return;
  event.preventDefault();
  void emit("seal-export", {
    url: link.href,
    status: device.exportResult ?? "cancelled",
  });
});
window.addEventListener("mock-menu", (event) => {
  const id = (event as CustomEvent<string>).detail;
  actions.get(id)?.onmessage(id);
});
mockIPC(
  async (command, payload) => {
    switch (command) {
      case "plugin:opener|open_url":
        device.external = (payload as { url: string }).url;
        return;
      case "plugin:menu|create_default":
        return [1, "main"];
      case "plugin:menu|items":
        return ["App", "File", "Edit", "View", "Window", "Help"].map(
          (id, index) => [index + 2, id, "Submenu"],
        );
      case "plugin:menu|new": {
        const { options, handler } = payload as {
          options: { id: string };
          handler: Action;
        };
        actions.set(options.id, handler);
        return [10 + actions.size, options.id];
      }
      case "plugin:menu|insert":
      case "plugin:menu|append": {
        const { rid, position } = payload as { rid: number; position?: number };
        // The app menu has two built-in entries ahead of Settings. The
        // first six View items follow the order of the numbered shortcuts.
        const expected = command.endsWith("append")
          ? 7
          : position === 0
            ? 5
            : 2;
        if (rid !== expected) throw new Error("Wrong submenu");
        return;
      }
      case "plugin:menu|set_text":
      case "plugin:menu|set_enabled":
        return;
      case "plugin:menu|set_as_app_menu":
        document.documentElement.dataset.menu = "installed";
        return null;
      case "telegram_payment": {
        const { code } = payload as { code: string | null };
        if (code === null) return !device.noTelegram;
        device.telegramOpened = String(code.length);
        return !device.telegramFailed;
      }
      case "payment_file":
        if (
          documents.length &&
          documents[0].id === (payload as { received: number | null }).received
        ) {
          device.consumed = String(documents.shift()!.id);
        }
        return documents[0] ?? null;
      case "first_frame":
        document.documentElement.dataset.firstFrame = String(
          Number(document.documentElement.dataset.firstFrame ?? 0) + 1,
        );
        return;
      case "native_info":
        if (sessionStorage.getItem("wait-for-platform")) {
          device.waitingForPlatform = "1";
          await new Promise((resolve) =>
            window.addEventListener("mock-platform", resolve, { once: true }),
          );
        }
        return {
          os: /iPhone/.test(navigator.userAgent) ? "ios" : "macos",
          arch: "aarch64",
          threads: 4,
          version: "0.1.0",
        };
      case "refresh_feedback": {
        const { intensity } = payload as { intensity: number };
        device.impacts = device.impacts
          ? `${device.impacts},${intensity}`
          : String(intensity);
        if (device.noHaptics) throw new Error("Feedback unavailable");
        return;
      }
      case "pin_create":
      case "pin_unlock": {
        const { id, pin, salt } = payload as {
          id: string;
          pin: string;
          salt: number[];
        };
        // Synthetic test PINs only. The fixture persists a digest across reloads.
        const digest = Array.from(
          new Uint8Array(
            await crypto.subtle.digest(
              "SHA-256",
              new TextEncoder().encode(id + pin),
            ),
          ),
        );
        const key = "fixture-pin-" + id;
        if (command === "pin_create")
          sessionStorage.setItem(key, JSON.stringify(digest));
        if (sessionStorage.getItem(key) !== JSON.stringify(digest))
          throw new Error("pin-retry:0");
        return salt.map((byte, i) => byte ^ digest[i]);
      }
      case "pin_forget":
        sessionStorage.removeItem(
          "fixture-pin-" + (payload as { id: string }).id,
        );
        return;
      case "biometric_status":
        if (device.waitForBiometry)
          await new Promise((resolve) =>
            window.addEventListener("mock-ready", resolve, { once: true }),
          );
        return {
          method: device.biometry ?? null,
          ready: Boolean(device.biometry),
          protected: true,
        };
      case "biometric_create":
      case "biometric_unlock": {
        const { id, salt } = payload as { id: string; salt: number[] };
        device.prompts = String(Number(device.prompts ?? 0) + 1);
        if (device.waitForBiometry || device.holdPrompt)
          await new Promise((resolve) =>
            window.addEventListener("mock-confirm", resolve, { once: true }),
          );
        if (device.cancelBiometry) throw new Error("cancelled");
        // Only an opaque test ID survives a reload. Echo the test salt as
        // deterministic PRF output to exercise local wrapping and unwrapping.
        if (command === "biometric_create")
          sessionStorage.setItem("test-credential", id);
        if (sessionStorage.getItem("test-credential") !== id)
          throw new Error("missing");
        return salt.slice();
      }
      case "biometric_forget":
        if (
          sessionStorage.getItem("test-credential") ===
          (payload as { id: string }).id
        )
          sessionStorage.removeItem("test-credential");
        return;
      case "account_copies":
        if (sessionStorage.getItem("fixture-copy-only"))
          return ["encrypted-copy.json"];
        return Array.from(copies.keys()).reverse();
      case "account_copy_read":
        return copies.get((payload as { name: string }).name) ?? null;
      case "account_copy_write": {
        const { name, text } = payload as { name: string; text: string };
        copies.set(name, text);
        device.copies = String(copies.size);
        return;
      }
      case "account_copies_forget":
        if (device.failRemoval)
          throw new Error("Could not remove local copies.");
        for (const name of copies.keys()) {
          const { account } = payload as { account: string | null };
          if (!account || name.startsWith("seal-account-" + account + "-"))
            copies.delete(name);
        }
        device.copies = String(copies.size);
        return;
      default:
        throw new Error("Unexpected native command " + command);
    }
  },
  { shouldMockEvents: true },
);
void listen("seal-zoom-in", () => {
  device.zoomRequests = String(Number(device.zoomRequests ?? 0) + 1);
});

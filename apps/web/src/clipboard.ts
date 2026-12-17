import { en } from "../../shared/i18n/core";

/**
 * How long the async Clipboard API gets before the selection copy runs instead. Some WebKit
 * browsers (Chrome and others on iPhone) expose it but leave its promise pending, so a copy
 * button that waits for it never says anything.
 */
export const CLIPBOARD_WAIT_MS = 1000;

/** Only called from an explicit copy/paste gesture. Never read at page load. */
export async function copyText(text: string) {
  if ((await clipboardWrite(text)) || selectionCopy(text)) return;
  throw new Error(
    en("Copy unavailable. Press and hold the text, then choose Copy."),
  );
}

async function clipboardWrite(text: string) {
  if (!navigator.clipboard?.writeText) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      navigator.clipboard.writeText(text).then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), CLIPBOARD_WAIT_MS);
      }),
    ]);
  } catch {
    // In-app browsers sometimes expose Clipboard but deny its async API.
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Copy through a selection, for browsers without a working Clipboard API. iOS copies only text
 * selected in a rendered, editable field: the field is moved off screen rather than made
 * transparent, editable but read-only (no keyboard), and selected with a range as well.
 */
function selectionCopy(text: string) {
  const previous = document.activeElement as HTMLElement | null;
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.contentEditable = "true";
  field.setAttribute("aria-hidden", "true");
  field.style.cssText =
    "position:fixed;top:0;left:-9999px;width:2em;height:2em;margin:0;padding:0;border:0;font-size:16px";
  // Inside an open dialog, so its focus trap doesn't pull focus back before the copy.
  (document.querySelector('[role="dialog"]') || document.body).append(field);
  const selection = window.getSelection();
  try {
    field.focus({ preventScroll: true });
    const range = document.createRange();
    range.selectNodeContents(field);
    selection?.removeAllRanges();
    selection?.addRange(range);
    field.select();
    field.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
    selection?.removeAllRanges();
    previous?.focus({ preventScroll: true });
  }
}

const EMPTY = "The clipboard is empty. Copy an address or note first.";

export async function pasteText() {
  // The SEAL app reads it natively: one tap, no second Paste prompt from the web view.
  if (import.meta.env.VITE_SHELL === "app") {
    const native = await import("./platform/native");
    const text = await native.readClipboardText().catch(() => undefined);
    if (typeof text === "string") {
      if (!text.trim()) throw new Error(EMPTY);
      return text;
    }
  }
  if (!navigator.clipboard?.readText)
    throw new Error("Press and hold the field, then choose Paste.");
  try {
    const text = await navigator.clipboard.readText();
    if (!text.trim()) throw new Error(EMPTY);
    return text;
  } catch (error) {
    if ((error as Error).message.includes("clipboard is empty")) throw error;
    throw new Error(
      "Clipboard access was not allowed. Press and hold the field, then choose Paste.",
    );
  }
}

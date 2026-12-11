import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLIPBOARD_WAIT_MS, copyText } from "./clipboard";

/** Just enough of a page for the selection copy: a field, a selection, execCommand. */
function page(copied: boolean) {
  const field = {
    value: "",
    style: { cssText: "" },
    contentEditable: "inherit",
    setAttribute: vi.fn(),
    focus: vi.fn(),
    select: vi.fn(),
    setSelectionRange: vi.fn(),
    remove: vi.fn(),
  };
  const selection = { removeAllRanges: vi.fn(), addRange: vi.fn() };
  const execCommand = vi.fn(() => copied);
  vi.stubGlobal("document", {
    activeElement: null,
    body: { append: vi.fn() },
    querySelector: () => null,
    createElement: () => field,
    createRange: () => ({ selectNodeContents: vi.fn() }),
    execCommand,
  });
  vi.stubGlobal("window", { getSelection: () => selection });
  return { field, selection, execCommand };
}

const clipboard = (writeText: (text: string) => Promise<void>) =>
  vi.stubGlobal("navigator", { clipboard: { writeText } });

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("copyText", () => {
  it("uses the Clipboard API when it answers", async () => {
    const { execCommand } = page(true);
    const writeText = vi.fn(async () => {});
    clipboard(writeText);
    await copyText("seal.abc");
    expect(writeText).toHaveBeenCalledWith("seal.abc");
    expect(execCommand).not.toHaveBeenCalled();
  });

  it("copies through a selection when the Clipboard API never answers", async () => {
    // Chrome on iPhone has left writeText pending: the button then said nothing at all.
    const { field, selection, execCommand } = page(true);
    clipboard(() => new Promise(() => {}));
    const copying = copyText("seal.abc");
    await vi.advanceTimersByTimeAsync(CLIPBOARD_WAIT_MS);
    await copying;
    expect(execCommand).toHaveBeenCalledWith("copy");
    // Selected the way iOS needs: an editable field, a range, and the field's own selection.
    expect(field.value).toBe("seal.abc");
    expect(field.contentEditable).toBe("true");
    expect(field.style.cssText).not.toContain("opacity:0");
    expect(selection.addRange).toHaveBeenCalled();
    expect(field.setSelectionRange).toHaveBeenCalledWith(0, 8);
    expect(field.remove).toHaveBeenCalled();
  });

  it("copies through a selection when the Clipboard API is refused or missing", async () => {
    const refused = page(true);
    clipboard(() =>
      Promise.reject(new DOMException("denied", "NotAllowedError")),
    );
    await copyText("seal.abc");
    expect(refused.execCommand).toHaveBeenCalledWith("copy");

    const missing = page(true);
    vi.stubGlobal("navigator", {});
    await copyText("seal.abc");
    expect(missing.execCommand).toHaveBeenCalledWith("copy");
  });

  it("says how to copy by hand when nothing could copy", async () => {
    page(false);
    clipboard(() => Promise.reject(new Error("denied")));
    await expect(copyText("seal.abc")).rejects.toThrow(
      "Copy unavailable. Press and hold the text, then choose Copy.",
    );
  });
});

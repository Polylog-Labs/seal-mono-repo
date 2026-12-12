import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FilePicker,
  RECOVERY_FILE_HINT,
  RECOVERY_FILE_TOUCH_HINT,
  savedFilesHint,
} from "./AccountFlowParts";

const IPHONE_CHROME =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0 Mobile/15E148 Safari/604.1";
const ANDROID_CHROME =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36";

afterEach(() => vi.unstubAllGlobals());

const picker = (coarse: boolean) => {
  vi.stubGlobal("window", { matchMedia: () => ({ matches: coarse }) });
  return renderToStaticMarkup(
    <FilePicker
      label="Your recovery file"
      hint={RECOVERY_FILE_HINT}
      touchHint={RECOVERY_FILE_TOUCH_HINT}
      onChange={() => {}}
    />,
  );
};

describe("FilePicker", () => {
  it("asks a phone to tap, never to drop", () => {
    const html = picker(true);
    expect(html).toContain("Tap to choose it from your files");
    expect(html).not.toContain("Drop");
    expect(html).toContain('class="file-picker touch"');
  });

  it("keeps the drop target on a computer", () => {
    const html = picker(false);
    expect(html).toContain("Drop your recovery file here, or choose it");
    expect(html).toContain('class="file-picker"');
  });
});

describe("savedFilesHint", () => {
  it("names the folder each phone browser saves into", () => {
    expect(savedFilesHint({ device: "iphone", safari: true }, "")).toBe(
      "Saved files are in the Files app, under Downloads.",
    );
    expect(
      savedFilesHint({ device: "iphone", safari: false }, IPHONE_CHROME),
    ).toBe("Saved files are in the Files app, under On My iPhone › Chrome.");
    expect(
      savedFilesHint({ device: "ipad", safari: false }, IPHONE_CHROME),
    ).toBe("Saved files are in the Files app, under On My iPad › Chrome.");
    expect(savedFilesHint({ device: "iphone", safari: false }, "FxiOS")).toBe(
      "Saved files are in the Files app.",
    );
    expect(savedFilesHint(undefined, ANDROID_CHROME)).toBe(
      "Saved files are in Downloads.",
    );
  });

  it("says nothing on a computer", () => {
    expect(savedFilesHint({ device: "mac", safari: true }, "")).toBeUndefined();
    expect(savedFilesHint(undefined, "Windows NT 10.0")).toBeUndefined();
  });
});

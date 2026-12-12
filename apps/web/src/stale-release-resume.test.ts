import { expect, it, vi } from "vitest";
import {
  RESUME_CHECK_AFTER_MS,
  releaseOf,
  reloadOnResumeIntoNewRelease,
} from "./stale-release";

const page = (build: string) =>
  `<!doctype html><html><head><meta name="seal-build" content="${build}"><meta charset="UTF-8"></head></html>`;

function setup({
  current = "aaaa",
  live = page("bbbb"),
  busy = false,
}: { current?: string; live?: string; busy?: boolean } = {}) {
  let listener: (() => void) | undefined;
  let state: DocumentVisibilityState = "visible";
  const reload = vi.fn();
  let time = 1_000_000;
  const fetched = vi.fn(async () => live);
  const beforeReload = vi.fn(async () => {
    expect(reload).not.toHaveBeenCalled();
  });
  const saved = new Map<string, string>();
  reloadOnResumeIntoNewRelease(
    {
      addEventListener: ((type: string, callback: () => void) => {
        if (type === "visibilitychange") listener = callback;
      }) as Document["addEventListener"],
      get visibilityState() {
        return state;
      },
      reload,
      release: () => current,
    },
    () => busy,
    fetched,
    {
      getItem: (key) => saved.get(key) ?? null,
      setItem: (key, value) => void saved.set(key, value),
    },
    () => time,
    beforeReload,
  );
  /** The page goes away for `ms`, then comes back. */
  const away = async (ms: number) => {
    state = "hidden";
    listener?.();
    time += ms;
    state = "visible";
    listener?.();
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  return { reload, fetched, beforeReload, away };
}

it("reads the release an index.html names", () => {
  expect(releaseOf(page("9670c36f832f2b7444e849e07b2a9b4a"))).toBe(
    "9670c36f832f2b7444e849e07b2a9b4a",
  );
  expect(releaseOf('<meta content="x1" name="seal-build" />')).toBe("x1");
  expect(releaseOf('<meta name="theme-color" content="#fff">')).toBe(undefined);
});

it("a page resumed after a while reloads into a newer release, dropping the account first", async () => {
  const { reload, fetched, beforeReload, away } = setup();
  await away(RESUME_CHECK_AFTER_MS);
  expect(fetched).toHaveBeenCalledTimes(1);
  expect(beforeReload).toHaveBeenCalledTimes(1);
  expect(reload).toHaveBeenCalledTimes(1);
});

it("a short trip away, the same release, a running proof or no network never reloads", async () => {
  const short = setup();
  await short.away(RESUME_CHECK_AFTER_MS - 1);
  expect(short.fetched).not.toHaveBeenCalled();
  for (const options of [
    { live: page("aaaa") },
    { busy: true },
    { live: "<html></html>" },
  ]) {
    const { reload, fetched, away } = setup(options);
    await away(RESUME_CHECK_AFTER_MS);
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
  }
  const offline = setup();
  offline.fetched.mockRejectedValueOnce(new TypeError("Load failed"));
  await offline.away(RESUME_CHECK_AFTER_MS);
  expect(offline.reload).not.toHaveBeenCalled();
});

it("the development server's page, which names no release, checks nothing", async () => {
  const { fetched, away } = setup({ current: "" });
  await away(RESUME_CHECK_AFTER_MS);
  expect(fetched).not.toHaveBeenCalled();
});

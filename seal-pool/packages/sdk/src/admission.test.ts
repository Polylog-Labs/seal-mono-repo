import { describe, expect, it, vi } from "vitest";
import { admissionDigest, admittedFetch, satisfiesWork, solveAdmission } from "./admission.js";

/** A relayer that admits a POST only with valid work on its current token. */
function relayer(difficulty = 1) {
  let token = `1.${"ab".repeat(32)}`;
  const seen: (string | null)[] = [];
  const fetch = (async (url: string, init: RequestInit = {}) => {
    const work = new Headers(init.headers).get("x-seal-work");
    seen.push(work);
    const [stamp, nonce] = work ? [work.slice(0, work.lastIndexOf(":")), work.slice(work.lastIndexOf(":") + 1)] : [];
    if (
      !work ||
      stamp !== token ||
      !satisfiesWork(admissionDigest(token, new URL(url).pathname, String(init.body), nonce!), difficulty)
    )
      return Response.json(
        { admission: { token, difficulty, expiresAt: Math.floor(Date.now() / 1000) + 600 } },
        { status: 428 },
      );
    return Response.json({ ok: true });
  }) as typeof globalThis.fetch;
  return { fetch, seen, rotate: () => (token = `2.${"cd".repeat(32)}`) };
}
const post = (body: string) => ({ method: "POST", body });

describe("admission", () => {
  it("does the next write's work on the last challenge, saving its round trip", async () => {
    const relay = relayer();
    expect((await admittedFetch(relay.fetch, "http://relay.test/relay/quote", post("a"))).status).toBe(200);
    expect(relay.seen.map(Boolean)).toEqual([false, true]);
    // The second write is admitted at once, on another path and body.
    expect((await admittedFetch(relay.fetch, "http://relay.test/relay/submit", post("b"))).status).toBe(200);
    expect(relay.seen.map(Boolean)).toEqual([false, true, true]);
    // A token the relayer no longer takes costs the 428 again, answered once.
    relay.rotate();
    expect((await admittedFetch(relay.fetch, "http://relay.test/relay/quote", post("c"))).status).toBe(200);
    expect(relay.seen.map(Boolean)).toEqual([false, true, true, true, true]);
  });

  it("keeps challenges apart by relayer and by transport", async () => {
    const one = relayer();
    await admittedFetch(one.fetch, "http://one.test/relay/quote", post("a"));
    await admittedFetch(one.fetch, "http://two.test/relay/quote", post("a"));
    expect(one.seen.map(Boolean)).toEqual([false, true, false, true]);
    const other = relayer();
    await admittedFetch(other.fetch, "http://one.test/relay/quote", post("a"));
    expect(other.seen.map(Boolean)).toEqual([false, true]);
  });

  it.each([
    { token: "invalid" }, { difficulty: 0 }, { difficulty: 26 }, { difficulty: 1.5 },
    { expiresAt: 0 }, { expiresAt: Number.MAX_SAFE_INTEGER + 1 },
  ])("stops before retrying a malformed or expired challenge %j", async (change) => {
    const admission = { token: `1.${"ab".repeat(32)}`, difficulty: 1, expiresAt: Math.floor(Date.now() / 1000) + 600, ...change };
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ admission }, { status: 428 }));
    await expect(admittedFetch(request, "http://relay.test/relay/submit", post("a"))).rejects.toThrow("Invalid or excessive");
    expect(request).toHaveBeenCalledOnce();
  });

  it("can renew an evicted challenge when one transport serves many origins", async () => {
    const relay = relayer();
    const write = (id: number) => admittedFetch(relay.fetch, `http://r${id}.test/relay/quote`, post("a"));
    for (let i = 0; i < 33; ++i) await write(i);
    expect((await write(32)).status).toBe(200);
    expect((await write(0)).status).toBe(200);
    expect(relay.seen.slice(-3).map(Boolean)).toEqual([true, false, true]);
  });

  it("does not retry when cancelled while waiting for the first response", async () => {
    const relay = relayer();
    const controller = new AbortController();
    const request: typeof fetch = async (url, init) => {
      const response = await relay.fetch(url, init);
      controller.abort(new Error("Quote cancelled"));
      return response;
    };
    await expect(admittedFetch(request, "http://relay.test/relay/quote", {
      ...post("a"), signal: controller.signal,
    })).rejects.toThrow("Quote cancelled");
    expect(relay.seen).toEqual([null]);
  });

  it("does not start a write if the caller has already cancelled", async () => {
    const request = vi.fn<typeof fetch>();
    const signal = AbortSignal.abort(new Error("Stopped"));
    await expect(admittedFetch(request, "http://relay.test/relay/quote", { ...post("a"), signal })).rejects.toBe(signal.reason);
    expect(request).not.toHaveBeenCalled();
  });

  it.each(["cancel", "expire"] as const)("stops on resume after the caller or clock ends the work (%s)", async (end) => {
    // For this salt and body the first attempt misses and the first one after the yield matches.
    vi.useFakeTimers({ now: 1_000, toFake: ["Date", "setTimeout", "clearTimeout"] });
    const random = vi.spyOn(crypto, "getRandomValues").mockImplementationOnce((buffer) => buffer);
    try {
      const challenge = { token: `1.${"ab".repeat(32)}`, difficulty: 1, expiresAt: 2 };
      const controller = new AbortController();
      const work = solveAdmission(challenge, "/relay/quote", "b", controller.signal);
      expect(vi.getTimerCount()).toBe(1);
      if (end === "cancel") controller.abort(new Error("Quote cancelled"));
      else vi.setSystemTime(2_000);
      const stopped = end === "cancel"
        ? expect(work).rejects.toBe(controller.signal.reason)
        : expect(work).rejects.toThrow("Admission challenge expired");
      vi.advanceTimersByTime(0);
      await stopped;
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(["cancel", "expire"] as const)("checks completed work before the transport runs (%s)", async (end) => {
    const relay = relayer();
    const url = "http://relay.test/relay/quote";
    vi.useFakeTimers({ now: 1_000, toFake: ["Date"] });
    try {
      await admittedFetch(relay.fetch, url, post("a"));
      // With this salt the first nonce works. The send resumes in a microtask.
      const random = vi.spyOn(crypto, "getRandomValues").mockImplementationOnce((buffer) => buffer);
      const controller = new AbortController();
      const write = admittedFetch(relay.fetch, url, { ...post("c"), signal: controller.signal });
      random.mockRestore();
      if (end === "cancel") {
        controller.abort(new Error("Stopped"));
        await expect(write).rejects.toBe(controller.signal.reason);
      } else {
        vi.setSystemTime(601_000);
        await expect(write).rejects.toThrow("Admission challenge expired");
      }
      expect(relay.seen.map(Boolean)).toEqual([false, true]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves cancellation when a cached challenge cannot be used", async () => {
    const relay = relayer(26);
    const url = "http://relay.test/relay/quote";
    await expect(admittedFetch(relay.fetch, url, post("a"))).rejects.toThrow("Invalid or excessive");
    const signal = AbortSignal.abort(new Error("Quote cancelled"));
    await expect(admittedFetch(relay.fetch, url, { ...post("b"), signal })).rejects.toBe(signal.reason);
    expect(relay.seen).toEqual([null]);
  });

  it("drops an unusable cached challenge and asks for a new one on the next write", async () => {
    const invalid = relayer(26);
    const valid = relayer();
    const request = vi.fn<typeof fetch>().mockImplementationOnce(invalid.fetch).mockImplementation(valid.fetch);
    const url = "http://relay.test/relay/quote";
    await expect(admittedFetch(request, url, post("a"))).rejects.toThrow("Invalid or excessive");
    expect((await admittedFetch(request, url, post("b"))).status).toBe(200);
    expect(invalid.seen).toEqual([null]);
    expect(valid.seen.map(Boolean)).toEqual([false, true]);
  });

  it("never resubmits a write after the admitted request loses its response", async () => {
    const relay = relayer();
    const lost = new Error("Connection closed");
    const request = vi.fn<typeof fetch>().mockImplementationOnce(relay.fetch).mockRejectedValueOnce(lost);
    const url = "http://relay.test/relay/submit";
    await expect(admittedFetch(request, url, post("a"))).rejects.toBe(lost);
    expect(request).toHaveBeenCalledTimes(2);
    expect(new Headers(request.mock.calls[1][1]?.headers).has("x-seal-work")).toBe(true);
  });

  it("sends reads as they are", async () => {
    const relay = relayer();
    await admittedFetch(relay.fetch, "http://relay.test/relay/quote", post("a"));
    const response = await admittedFetch(relay.fetch, "http://relay.test/relay/status/1", {});
    expect(response.status).toBe(428);
    expect(relay.seen.at(-1)).toBeNull();
  });

  it("returns a 428 that carries no challenge as it is", async () => {
    let calls = 0;
    const proxy = (async () => {
      calls++;
      return new Response("<html>Precondition Required</html>", { status: 428 });
    }) as typeof globalThis.fetch;
    const response = await admittedFetch(proxy, "http://relay.test/relay/submit", post("a"));
    expect(response.status).toBe(428);
    expect(calls).toBe(1);
  });
});

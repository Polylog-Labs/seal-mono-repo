import { describe, expect, it } from "vitest";
import { admissionDigest, admittedFetch, satisfiesWork } from "./admission.js";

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

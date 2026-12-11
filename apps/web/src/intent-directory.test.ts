import { afterEach, expect, it, vi } from "vitest";
import infoFixture from "../../../scripts/tests/fixtures/relayer-wire/hash-based/info.json";
import { intentDirectory, withIntentHub } from "./intent-directory";
import type { Config } from "./types";

const hub = "https://primary.example";
const peer = "https://peer.example";
let sequence = 0;
function fixture() {
  const info = { ...infoFixture.body, intentPeers: [peer] };
  const config = { chainId: Number(info.chainId), pool: info.pool, deploymentId: String(++sequence),
    sealPool: { pool: info.pool }, walletDeployment: { intents: "0x" + "11".repeat(20) },
    relayerUrl: hub, relayerTransport: "private-queue" } as Config;
  const infos = new Map([[hub, info], [peer, info]]);
  const request: typeof fetch = async url => {
    const data = infos.get(new URL(String(url)).origin);
    if (!data) throw new Error("Offline");
    return Response.json(data);
  };
  return { config, info, infos, request };
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("retries an unavailable order book at a verified peer, and stops on a refusal", async () => {
  const {config, request} = fixture();
  const read = vi.fn(async (url: string) => {
    if (url === hub) throw Object.assign(new Error("Unavailable"), {status:503});
    return ["order"];
  });
  await expect(withIntentHub(config, read, request)).resolves.toMatchObject({value:["order"], url:peer, attempted:[hub,peer]});
  const rejected = vi.fn(async () => { throw Object.assign(new Error("conflict"), {status:409}); });
  await expect(withIntentHub(config, rejected, request)).rejects.toThrow("conflict");
  expect(rejected).toHaveBeenCalledTimes(1);
});
it("uses the verified list after a reload with the hub offline and expires stale entries", async () => {
  const { config, info, infos, request } = fixture();
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k),
    setItem: (k: string, v: string) => storage.set(k, v),
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  await intentDirectory(
    { ...config, relayerSubmissionKey: info.submissionKey },
    request,
  );
  infos.delete(hub);
  vi.resetModules();
  const reloaded = await import("./intent-directory");
  expect(await reloaded.intentDirectory(config, request)).toMatchObject({
    peers: [peer],
    cached: true,
  });
  expect(
    (
      await reloaded.intentDirectory(
        { ...config, relayerUrl: "https://custom.example" },
        request,
      )
    ).peers,
  ).toEqual([]);
  vi.setSystemTime(Date.now() + 86_400_001);
  expect((await reloaded.intentDirectory(config, request)).peers).toEqual([]);
});

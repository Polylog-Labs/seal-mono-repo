import { createHash } from "node:crypto";
import { admissionDigest, admittedFetch, satisfiesWork } from "@seal-pool/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BACKUP_BUCKET,
  backupFromBase64,
  deriveBackupKeys,
  signatureId,
  signedWrite,
  writeMessage,
} from "./account-backup-crypto";
import {
  GAP,
  RETAINED,
  backupRelayers,
  configuredBackupRelayers,
  backupTargets,
  fetchAllBackups,
  findEnd,
  findEnds,
  newBackupLog,
  readSlot,
  uploadBackup,
  type BackupLog,
  type BackupLogStore,
} from "./account-backup-relayer";
import { relayerStatsKey, userRelayersKey } from "./relayer-pool";
import type { Config } from "./types";

const sha = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");
type Slot =
  | { state: "stored"; data: string; signature: string; erase: string }
  | { state: "erased"; token: string };

/** An in-memory relayer with the Rust store's rules (intent-service-rs storage/backup.rs). */
class FakeRelayer {
  slots = new Map<string, Slot>();
  down = false;
  /** Says every slot is taken, without a copy to show for it. */
  liar = false;
  posted: { id: string; body: string }[] = [];
  spent = new Set<string>();
  constructor(
    readonly url: string,
    readonly peers: string[] = [],
  ) {}
  async handle(path: string, init: RequestInit = {}): Promise<Response> {
    if (this.down) throw new TypeError("Failed to fetch");
    // The relayer serves backups under /archive/backup/ and /backup/ alike; admission work binds
    // the path as requested.
    const requested = path;
    path = path.replace(/^\/archive(?=\/backup\/)/, "");
    const json = (status: number, value: unknown) =>
      new Response(JSON.stringify(value), { status });
    if (path === "/backup/info")
      return json(200, { format: "seal-backup-v2", peers: this.peers });
    const parts = path.split("/").slice(2);
    const [id, action] = parts;
    const slot = this.slots.get(id);
    if (init.method !== "POST") {
      if (!slot) return json(404, { error: "No backup here" });
      return json(200, { format: "seal-backup-v2", id, ...slot });
    }
    const body = String(init.body);
    if (action === "erase") {
      const { token } = JSON.parse(body);
      if (!slot) return json(404, {});
      if (slot.state === "erased") return json(200, { erased: true });
      if (sha(Buffer.from(token, "hex")) !== slot.erase) return json(403, {});
      this.slots.set(id, { state: "erased", token });
      return json(200, { erased: true });
    }
    const work = new Headers(init.headers).get("x-seal-work");
    const admission = "1.".padEnd(66, "a");
    if (
      !work ||
      this.spent.has(work) ||
      !satisfiesWork(
        admissionDigest(admission, requested, body, work.split(":")[1]),
        1,
      )
    )
      return json(428, {
        admission: {
          token: admission,
          difficulty: 1,
          expiresAt: Math.floor(Date.now() / 1000) + 600,
        },
      });
    this.spent.add(work);
    this.posted.push({ id, body });
    if (this.liar) return json(409, { error: "Taken" });
    const write = JSON.parse(body);
    const data = backupFromBase64(write.data);
    if (data.length !== BACKUP_BUCKET) return json(400, {});
    // Every write, the first included, must be signed by the slot's own key.
    if (
      signatureId(
        writeMessage(id, write.erase, data),
        backupFromBase64(write.signature),
      ) !== id
    )
      return json(403, { error: "This write isn't signed by the slot's key" });
    if (slot)
      return slot.state === "stored" &&
        slot.data === write.data &&
        slot.signature === write.signature
        ? json(200, { stored: true })
        : json(409, { error: "This slot holds another copy" });
    this.slots.set(id, { state: "stored", ...write });
    return json(200, { stored: true });
  }
}
function network(...relayers: FakeRelayer[]) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const relayer = relayers.find((r) => r.url === url.origin);
    if (!relayer) throw new TypeError("Failed to fetch");
    return relayer.handle(url.pathname, init);
  }) as typeof fetch;
}
const config = (relayerUrl: string) => ({ relayerUrl }) as Config;
const prf = (byte: number) => new Uint8Array(32).fill(byte);
function memory(): BackupLogStore & { log: BackupLog | null } {
  return {
    log: null,
    async read() {
      return this.log && structuredClone(this.log);
    },
    async write(log) {
      this.log = structuredClone(log);
    },
  };
}
const file = (n: number) => JSON.stringify({ format: "seal-account", n });
afterEach(() => vi.unstubAllGlobals());

describe("relayers", () => {
  it("lists configured backup origins for an offline recovery file without probing them", () => {
    const deployment = {
      chainId: 1,
      pool: "0x" + "21".repeat(20),
      relayerUrl: "https://A.example/",
      relayers: [
        "https://a.example",
        "https://b.example/",
        "https://b.example/route",
        "https://user@excluded.example",
        "http://example.com",
        "https://bad.example?query",
      ],
    } as Config;
    const network = vi.fn();
    vi.stubGlobal("fetch", network);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) =>
        key === userRelayersKey(deployment)
          ? JSON.stringify([
              "https://mine.example:8443",
              "https://ignored.example/path",
            ])
          : null,
    });
    expect(configuredBackupRelayers(deployment)).toEqual([
      "https://a.example",
      "https://b.example",
      "https://mine.example:8443",
    ]);
    expect(
      configuredBackupRelayers({
        ...deployment,
        relayers: Array.from(
          { length: 20 },
          (_, i) => `https://archive-${i}.example`,
        ),
      }),
    ).toHaveLength(10);
    expect(network).not.toHaveBeenCalled();
  });
  it("uses the deployment's relayers and ignores the peers a relayer names", async () => {
    const a = new FakeRelayer("https://a.example", [
      "https://b.example",
      "http://evil.example",
    ]);
    const b = new FakeRelayer("https://b.example");
    expect(await backupRelayers(config(a.url), network(a, b))).toEqual([
      "https://a.example",
    ]);
    const listed = {
      relayerUrl: a.url,
      relayers: [a.url, "https://b.example/", "http://evil.example"],
    } as Config;
    expect(await backupRelayers(listed, network(a, b))).toEqual([a.url, b.url]);
    // A relayer that is down is still tried; one without backups is not.
    a.down = true;
    expect(await backupRelayers(config(a.url), network(a))).toEqual([a.url]);
    expect(await backupRelayers(listed, network(a))).toEqual([a.url, b.url]);
    expect(await backupRelayers({} as Config, network(a))).toEqual([]);
  });

  it("uses a Tor mirror's own origin as its relayer, and no other plain-HTTP one", async () => {
    const onion = `http://${"a".repeat(56)}.onion`;
    vi.stubGlobal("location", {
      origin: onion,
      hostname: new URL(onion).hostname,
      pathname: "/",
    });
    const mirror = new FakeRelayer(onion, ["http://other.onion"]);
    expect(await backupRelayers(config(`${onion}/`), network(mirror))).toEqual([
      onion,
    ]);
    expect(
      await backupRelayers(config("http://relay.example"), network(mirror)),
    ).toEqual([]);
  });

  it("never sends backups through a relayer that submitted this browser's actions, when another exists", () => {
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    });
    const deployment = {
      chainId: 11155111,
      pool: `0x${"11".repeat(20)}`,
      relayerUrl: "https://primary.example",
    } as Config;
    const all = [
      "https://primary.example",
      "https://pooled.example",
      "https://other.example",
    ];
    // The deployment's own relayer carries intents and deliveries.
    expect(backupTargets(deployment, all)).toEqual([
      "https://pooled.example",
      "https://other.example",
    ]);
    // A pooled relayer that was handed an action (it broadcast one) is left out too.
    const stats = {
      quotes: 3,
      failures: 0,
      latencyMs: 9,
      broadcasts: 1,
      broadcastMs: 9,
      stalls: 0,
      refusals: 0,
      at: Date.now(),
    };
    values.set(
      relayerStatsKey(deployment),
      JSON.stringify({ "https://pooled.example": stats }),
    );
    expect(backupTargets(deployment, all)).toEqual(["https://other.example"]);
    // Quotes alone don't count: a quote carries no action.
    values.set(
      relayerStatsKey(deployment),
      JSON.stringify({ "https://pooled.example": { ...stats, broadcasts: 0 } }),
    );
    expect(backupTargets(deployment, all)).toEqual([
      "https://pooled.example",
      "https://other.example",
    ]);
    // Only submitting relayers: any but the deployment's own. Only one relayer: that one.
    values.set(
      relayerStatsKey(deployment),
      JSON.stringify({ "https://pooled.example": stats }),
    );
    expect(backupTargets(deployment, all.slice(0, 2))).toEqual([
      "https://pooled.example",
    ]);
    expect(backupTargets(deployment, all.slice(0, 1))).toEqual([
      "https://primary.example",
    ]);
  });
});

describe("relayer backup", () => {
  it("writes each copy to a fresh slot, signed by that slot's key, and keeps nothing that links them", async () => {
    const keys = await deriveBackupKeys(prf(1));
    const a = new FakeRelayer("https://a.example");
    const b = new FakeRelayer("https://b.example");
    const store = memory();
    for (let n = 0; n < 3; n++) {
      const result = await uploadBackup(keys, file(n), [a.url, b.url], {
        store,
        request: network(a, b),
      });
      expect(result).toMatchObject({
        index: n,
        stored: [a.url, b.url],
        missed: [],
        stale: false,
      });
    }
    const ids = await Promise.all([0, 1, 2].map((i) => keys.slot(i)));
    expect([...a.slots.keys()]).toEqual(ids);
    expect(new Set(ids).size).toBe(3);
    // One size, one shape, no version numbers or times: nothing ties one slot to another.
    for (const body of a.posted.map((p) => JSON.parse(p.body))) {
      expect(Object.keys(body).sort()).toEqual(["data", "erase", "signature"]);
      expect(backupFromBase64(body.data).length).toBe(BACKUP_BUCKET);
    }
    expect(store.log).toMatchObject({ next: 3, erase: [] });
    expect(store.log?.own.map((copy) => copy.index)).toEqual([0, 1, 2]);
    expect(store.log?.own[0].relayers).toEqual([a.url, b.url]);
    expect(store.log?.pending).toBeUndefined();
  }, 30_000);

  it("restores across many versions and gaps, merging every copy it finds", async () => {
    const keys = await deriveBackupKeys(prf(2));
    const a = new FakeRelayer("https://a.example");
    const b = new FakeRelayer("https://b.example");
    const request = network(a, b);
    const phone = memory();
    const laptop = memory();
    // Two devices take turns for 24 copies; b is down for a stretch, so it has gaps of its own.
    for (let n = 0; n < 24; n++) {
      b.down = n >= 6 && n < 12;
      const device = n % 2 ? laptop : phone;
      await uploadBackup(keys, file(n), [a.url, b.url], {
        store: device,
        request,
      });
    }
    b.down = false;
    // Each device erased its own copies older than its newest RETAINED. (Where the two raced for
    // one slot while b was down, each relayer kept a different copy: neither device erases it.)
    for (const device of [phone, laptop]) {
      expect(device.log?.own.length).toBe(RETAINED);
      expect(device.log?.erase).toEqual([]);
    }
    const states = async (relayer: FakeRelayer) =>
      Promise.all(
        Array.from(
          { length: 64 },
          async (_, i) => relayer.slots.get(await keys.slot(i))?.state,
        ),
      );
    const [onA, onB] = await Promise.all([states(a), states(b)]);
    expect(
      onA.filter((state) => state === "erased").length,
    ).toBeGreaterThanOrEqual(24 - 2 * RETAINED - 2);
    const stored = onA
      .map((state, i) => (state === "stored" || onB[i] === "stored" ? i : -1))
      .filter((i) => i >= 0);
    // A copy every relayer lost leaves a hole the restore steps over.
    const lost = stored.at(-3)!;
    a.slots.delete(await keys.slot(lost));
    b.slots.delete(await keys.slot(lost));
    const { copies: restored } = await fetchAllBackups(
      keys,
      [a.url, b.url],
      request,
    );
    const expected = stored.filter((i) => i !== lost).reverse();
    expect([...new Set(restored.map((r) => r.version))]).toEqual(expected);
    // Every copy found, both of a slot the devices raced for, and each device's newest.
    const contents = restored.map((r) => JSON.parse(r.text).n);
    expect(contents).toContain(22);
    expect(contents).toContain(23);
    const copies = async (i: number) => {
      const id = await keys.slot(i);
      return new Set(
        [a, b]
          .map((relayer) => relayer.slots.get(id))
          .flatMap((slot) => (slot?.state === "stored" ? [slot.data] : [])),
      ).size;
    };
    const counts = await Promise.all(expected.map(copies));
    expect(restored.length).toBe(counts.reduce((sum, n) => sum + n, 0));
    expect(restored.every((r) => r.storedAt > 0)).toBe(true);
    // A device whose log is gone finds the next free slot the same way.
    const fresh = memory();
    const result = await uploadBackup(keys, file(24), [a.url, b.url], {
      store: fresh,
      request,
    });
    expect(result.index).toBe(stored.at(-1)! + 1);
  }, 120_000);

  it("restores the lost phone's copy after 100 laptop uploads", async () => {
    const keys = await deriveBackupKeys(prf(51));
    const relayer = new FakeRelayer("https://archive.example");
    const request = network(relayer);
    const laptop = memory();
    const note = JSON.stringify({ received: "phone payment" });
    await uploadBackup(keys, note, [relayer.url], { store: memory(), request });
    for (let index = 0; index < 100; index++)
      await uploadBackup(keys, file(index), [relayer.url], {
        store: laptop,
        request,
      });
    const { copies: restored } = await fetchAllBackups(
      keys,
      [relayer.url],
      request,
    );
    expect(restored.map((copy) => copy.text)).toEqual([
      file(99),
      file(98),
      file(97),
      note,
    ]);
  }, 120_000);

  it("finds the end of thousands of copies in a few dozen reads, past small holes", async () => {
    for (const [end, holes] of [
      [0, []],
      [1, []],
      [2_000, [5, 6, 7, 8, 1_000, 1_997]],
      [1_234_567, [1_234_000]],
      // The newest copy lost everywhere is indistinguishable from never written: write there.
      [50, [49]],
    ] as [number, number[]][]) {
      let reads = 0;
      const exists = async (i: number) => {
        reads++;
        return i < end && !holes.includes(i);
      };
      expect(await findEnd(exists)).toBe(
        holes.includes(end - 1) ? end - 1 : end,
      );
      expect(reads).toBeLessThan(2 * Math.log2(end + 2) + 4 * GAP + 8);
    }
  });

  it("finds copies a later relayer holds after the earlier relayer is gone", async () => {
    for (const before of [1, 3, 8, 21]) {
      const keys = await deriveBackupKeys(prf(20 + before));
      const a = new FakeRelayer("https://a.example");
      const b = new FakeRelayer("https://b.example");
      const store = memory();
      for (let n = 0; n < before; n++)
        await uploadBackup(keys, file(n), [a.url], {
          store,
          request: network(a),
        });
      // The user switches relayers; the second copy on the new one starts a run.
      for (let n = before; n < before + 6; n++)
        await uploadBackup(keys, file(n), [b.url], {
          store,
          request: network(b),
        });
      const { copies: only } = await fetchAllBackups(keys, [b.url], network(b));
      expect(only.map((r) => JSON.parse(r.text).n)[0]).toBe(before + 5);
      expect(only).toHaveLength(RETAINED);
      // With both there, copies on either side of the skip are merged.
      const { copies: both } = await fetchAllBackups(
        keys,
        [a.url, b.url],
        network(a, b),
      );
      expect(both.map((r) => JSON.parse(r.text).n)[0]).toBe(before + 5);
      // A device that remembers nothing continues after the newest run.
      const fresh = await uploadBackup(keys, file(99), [b.url], {
        store: memory(),
        request: network(b),
      });
      expect(fresh.index).toBe(Math.max(...only.map((r) => r.version)) + 1);
    }
  }, 120_000);

  it("finds every run within a relayer's request limit", async () => {
    for (const [held, ends] of [
      [(i) => i < 0, [0]],
      [(i) => i < 1, [1]],
      [(i) => i < 20, [20]],
      [(i) => i < 7_000, [7_000]],
      [(i) => i >= 512 && i < 700, [700]],
      [(i) => i < 500 || (i >= 512 && i < 700), [500, 700]],
      [
        (i) => i < 9 || (i >= 16 && i < 40) || (i >= 4_096 && i < 5_000),
        [9, 40, 5_000],
      ],
    ] as [(i: number) => boolean, number[]][]) {
      const read = new Set<number>();
      const found = await findEnds(async (i) => (read.add(i), held(i)));
      expect(found).toEqual(ends);
      // Discovery is logarithmic; recovery then walks the authenticated history.
      expect(read.size).toBeLessThan(90);
    }
  });

  it("uploads the first copy of a new account without searching for older ones", async () => {
    const keys = await deriveBackupKeys(prf(23));
    const a = new FakeRelayer("https://a.example");
    const store = memory();
    await store.write(newBackupLog());
    const request = network(a);
    const reads: string[] = [];
    const result = await uploadBackup(keys, file(0), [a.url], {
      store,
      request: (async (url, init) => {
        if ((init?.method ?? "GET") === "GET") reads.push(String(url));
        return request(url, init);
      }) as typeof fetch,
    });
    expect(result).toMatchObject({ index: 0, stored: [a.url] });
    expect(reads).toEqual([]);
  });

  it("does not skip slots while the same relayers keep every copy", async () => {
    const keys = await deriveBackupKeys(prf(19));
    const a = new FakeRelayer("https://a.example");
    const b = new FakeRelayer("https://b.example");
    const store = memory();
    const request = network(a, b);
    for (let n = 0; n < 6; n++) {
      // A relayer that is briefly away does not start a new run.
      b.down = n === 2;
      const result = await uploadBackup(keys, file(n), [a.url, b.url], {
        store,
        request,
      });
      expect(result.index).toBe(n);
    }
  }, 60_000);

  it("sends a signed write again unchanged until a relayer stores it", async () => {
    const keys = await deriveBackupKeys(prf(3));
    const a = new FakeRelayer("https://a.example");
    const store = memory();
    const request = network(a);
    await uploadBackup(keys, file(0), [a.url], { store, request });
    a.down = true;
    await expect(
      uploadBackup(keys, file(1), [a.url], { store, request }),
    ).rejects.toThrow();
    const pending = store.log?.pending;
    expect(pending).toMatchObject({ index: 1 });
    expect(store.log?.signed["1"]).toBe(1);
    a.down = false;
    // The next copy carries newer content, but the slot's key has signed: the same bytes go first.
    const result = await uploadBackup(keys, file(2), [a.url], {
      store,
      request,
    });
    expect(result).toMatchObject({ index: 1, stale: true });
    expect(a.posted.at(-1)?.body).toBe(pending?.body);
    expect(store.log?.signed["1"]).toBe(1);
    const next = await uploadBackup(keys, file(2), [a.url], { store, request });
    expect(next).toMatchObject({ index: 2, stale: false });
    // A lost pending write is re-signed at most once more; then the slot is skipped.
    store.log!.signed["3"] = 2;
    expect(
      (await uploadBackup(keys, file(3), [a.url], { store, request })).index,
    ).toBe(4);
  }, 30_000);

  it("refuses a slot filled by someone else's key, and steps past one another device filled", async () => {
    const keys = await deriveBackupKeys(prf(4));
    const a = new FakeRelayer("https://a.example");
    const request = network(a);
    // A squatter can't sign for a slot these words name, so it can't fill it first.
    const squatter = await signedWrite(
      await deriveBackupKeys(prf(5)),
      0,
      file(0),
    );
    const id = await keys.slot(0);
    const response = await admittedFetch(
      request,
      `${a.url}/archive/backup/${id}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: squatter.body,
      },
    );
    expect(response.status).toBe(403);
    expect(a.slots.has(id)).toBe(false);
    // Another device of this account took slot 0: this one moves on.
    await uploadBackup(keys, file(1), [a.url], { store: memory(), request });
    const late = memory();
    late.log = {
      format: "seal-backup-log",
      version: 2,
      next: 0,
      own: [],
      erase: [],
      signed: {},
    };
    expect(
      (await uploadBackup(keys, file(2), [a.url], { store: late, request }))
        .index,
    ).toBe(1);
    // A relayer that claims a slot is taken without a copy to show is not believed.
    a.liar = true;
    await expect(
      uploadBackup(keys, file(3), [a.url], { store: late, request }),
    ).rejects.toThrow();
    expect(late.log?.pending?.index).toBe(2);
  });

  it("distinguishes full backup storage from a network outage", async () => {
    const keys = await deriveBackupKeys(prf(76));
    const a = new FakeRelayer("https://a.example");
    const b = new FakeRelayer("https://b.example");
    const send = network(a, b);
    const request: typeof fetch = (url, init) =>
      init?.method === "POST" && String(url).startsWith(a.url)
        ? Promise.resolve(new Response(null, { status: 507 }))
        : send(url, init);
    await expect(
      uploadBackup(keys, file(1), [a.url], { store: memory(), request }),
    ).rejects.toThrow("backup storage is full");
    expect(
      await uploadBackup(keys, file(2), [a.url, b.url], {
        store: memory(),
        request,
      }),
    ).toMatchObject({ stored: [b.url], missed: [a.url], full: [a.url] });
  });

  it("restores the first new copy written after a relayer database is lost", async () => {
    const keys = await deriveBackupKeys(prf(52));
    const relayer = new FakeRelayer("https://a.example");
    const store = memory();
    const local = new Set<string>();
    const send = network(relayer);
    const request: typeof fetch = (url, init) => {
      if (new URL(String(url)).search === "?local") local.add(String(url));
      return send(url, init);
    };
    for (let n = 0; n < 9; n++)
      await uploadBackup(keys, file(n), [relayer.url], { store, request });
    relayer.slots.clear();
    const result = await uploadBackup(keys, file(9), [relayer.url], {
      store,
      request,
    });
    expect(
      local.has(`${relayer.url}/archive/backup/${await keys.slot(8)}?local`),
    ).toBe(true);
    expect(result.index).toBe(16);
    const { copies: restored } = await fetchAllBackups(
      keys,
      [relayer.url],
      request,
    );
    expect(restored.map((copy) => copy.text)).toEqual([file(9)]);
  }, 60_000);

  it("keeps the last generations on an archive that can read and erase but cannot accept a replacement", async () => {
    const keys = await deriveBackupKeys(prf(53));
    const a = new FakeRelayer("https://a.example");
    const b = new FakeRelayer("https://b.example");
    const store = memory();
    const send = network(a, b);
    let full = false;
    const request: typeof fetch = (url, init) =>
      full &&
      String(url).startsWith(b.url) &&
      init?.method === "POST" &&
      !String(url).endsWith("/erase")
        ? Promise.resolve(new Response(null, { status: 507 }))
        : send(url, init);
    for (let n = 0; n < 7; n++) {
      full = n >= RETAINED;
      await uploadBackup(keys, file(n), [a.url, b.url], { store, request });
    }
    const { copies: retained } = await fetchAllBackups(keys, [b.url], request);
    expect(retained.map((copy) => copy.text)).toEqual([
      file(2),
      file(1),
      file(0),
    ]);
  }, 60_000);

  it("proves an erase only with the words' token", async () => {
    const keys = await deriveBackupKeys(prf(6));
    const a = new FakeRelayer("https://a.example");
    const request = network(a);
    const store = memory();
    for (let n = 0; n <= RETAINED; n++)
      await uploadBackup(keys, file(n), [a.url], { store, request });
    expect(await readSlot(a.url, keys, 0, request)).toEqual({
      state: "erased",
    });
    expect((await readSlot(a.url, keys, 1, request)).state).toBe("stored");
    // An erase claim with another token, or a copy these words don't open, counts for nothing.
    a.slots.set(await keys.slot(1), {
      state: "erased",
      token: "00".repeat(32),
    });
    expect(await readSlot(a.url, keys, 1, request)).toEqual({
      state: "invalid",
    });
    const other = await signedWrite(await deriveBackupKeys(prf(7)), 2, file(9));
    a.slots.set(await keys.slot(2), {
      state: "stored",
      ...JSON.parse(other.body),
    });
    expect(await readSlot(a.url, keys, 2, request)).toEqual({
      state: "invalid",
    });
    expect(await readSlot(a.url, keys, 99, request)).toEqual({
      state: "missing",
    });
  }, 30_000);

  it("returns nothing when no relayer has a copy, and says so when none answer", async () => {
    const keys = await deriveBackupKeys(prf(8));
    const a = new FakeRelayer("https://a.example");
    expect(await fetchAllBackups(keys, [a.url], network(a))).toEqual({
      copies: [],
      unavailable: [],
    });
    a.down = true;
    const b = new FakeRelayer("https://b.example");
    const send = network(a, b);
    const request: typeof fetch = (url, init) =>
      String(url).startsWith(a.url)
        ? Promise.resolve(new Response(null, { status: 503 }))
        : send(url, init);
    expect(await fetchAllBackups(keys, [a.url, b.url], request)).toEqual({
      copies: [],
      unavailable: [a.url],
    });
  });
});

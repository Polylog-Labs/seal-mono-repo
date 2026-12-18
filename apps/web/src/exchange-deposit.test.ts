import { describe, expect, it, vi } from "vitest";
import { AbiCoder, getAddress, toBeHex, type Signer } from "ethers";
import { otherMode, type DepositAddress } from "@seal-pool/sdk";
import {
  DepositSweepRefused,
  depositSweepRegistration,
  depositSweepStatus,
  depositSweepText,
  depositSweeper,
  depositSweeperFromInfo,
  exchangeDepositFeeText,
  exchangeDepositFees,
  exchangeDepositGate,
  exchangeDepositGateText,
  depositAddressSlot,
  findExchangeDepositAddress,
  parseDepositSweepStatus,
  readDepositAddress,
  registerDepositAddress,
  saveShownDepositAddress,
  shownDepositAddress,
  sweepFromWallet,
  takesEth,
  watchDepositAddress,
  type DepositAddressState,
} from "./exchange-deposit";
import type { Config } from "./types";

const usdc = { symbol: "USDC", decimals: 6, mode: "idle" } as const;
const earning = { ...usdc, mode: "aave" } as const;
const wbtc = { symbol: "WBTC", decimals: 8, mode: "idle" } as const;
const weth = { symbol: "ETH", decimals: 18, mode: "idle" } as const;
const fake = (index: number) =>
  ({
    address: getAddress(`0x${(index + 1).toString(16).padStart(40, "0")}`),
    index,
    terms: {
      position: toBeHex(42n, 32),
      precommitment: toBeHex(5, 32),
      hint: `0x01${"ab".repeat(31)}`,
      maxFee: 3_000_000n,
      maxFeeBps: 200,
      rescuer: `0x${"44".repeat(20)}`,
    },
  }) as unknown as DepositAddress;

describe("whether an exchange deposit is offered", () => {
  const positions = [
    earning,
    usdc,
    { symbol: "USDT", decimals: 6, mode: "idle" },
    { symbol: "DAI", decimals: 18, mode: "aave" },
    weth,
    wbtc,
  ] as const;
  const deployment = (depositAddresses?: string) => ({
    chainName: "Sepolia",
    chainId: 11155111,
    walletDeployment: { depositAddresses, positions },
  });

  it("is ready for a stablecoin or ETH where the deployment has the factory", () => {
    const gate = exchangeDepositGate(deployment(`0x${"16".repeat(20)}`), usdc);
    expect(gate).toEqual({ kind: "ready", fees: exchangeDepositFees(usdc) });
  });

  it("only suggests assets with an idle position and a fee schedule", () => {
    const config = deployment(`0x${"16".repeat(20)}`);
    expect(exchangeDepositGate(config, earning)).toEqual({ kind: "custody" });
    expect(exchangeDepositGate(config, weth).kind).toBe("ready");
    const onlyEth = {
      ...config,
      walletDeployment: {
        ...config.walletDeployment,
        positions: [earning, weth],
      },
    };
    const unavailable = exchangeDepositGate(onlyEth, wbtc);
    expect(unavailable).toEqual({
      kind: "token",
      token: "WBTC",
      takes: ["ETH"],
    });
    if (unavailable.kind === "token")
      expect(exchangeDepositGateText(unavailable)).toBe(
        "Choose ETH for a new deposit address on this network.",
      );
  });

  it("says when the deployment has no deposit-address contract", () => {
    const gate = exchangeDepositGate(deployment(), usdc);
    expect(gate).toEqual({ kind: "no-factory", network: "Sepolia" });
    expect(exchangeDepositGateText(gate as never)).toBe(
      "Deposit addresses aren’t available on Sepolia: this deployment has no deposit-address contract.",
    );
  });

  it("names the tokens it takes when the chosen one has no fee schedule", () => {
    const gate = exchangeDepositGate(deployment(`0x${"16".repeat(20)}`), wbtc);
    expect(gate).toEqual({
      kind: "token",
      token: "WBTC",
      takes: ["USDC", "USDT", "ETH"],
    });
    expect(exchangeDepositGateText(gate as never)).toBe(
      "Choose USDC, USDT or ETH for a new deposit address on this network.",
    );
  });
});

describe("deposit from an exchange", () => {
  it("offers stablecoins and ETH with small fee caps, and nothing else", () => {
    expect(exchangeDepositFees(usdc)).toEqual({
      maxFee: 3_000_000n,
      maxFeeBps: 200,
    });
    expect(exchangeDepositFees(weth)).toEqual({
      maxFee: 10n ** 15n,
      maxFeeBps: 200,
    });
    expect(
      exchangeDepositFees({ symbol: "WBTC", decimals: 8 }),
    ).toBeUndefined();
    expect(exchangeDepositFeeText(exchangeDepositFees(usdc)!, usdc)).toBe(
      "up to 3 USDC, and at most 2% of the deposit",
    );
    expect(exchangeDepositFeeText(exchangeDepositFees(weth)!, weth)).toBe(
      "up to 0.001 ETH, and at most 2% of the deposit",
    );
  });

  it("refuses an address the factory computes differently", async () => {
    const address = fake(0);
    const coder = AbiCoder.defaultAbiCoder();
    const read = (account: string) => ({
      call: async () =>
        coder.encode(["address", "uint256", "uint256"], [account, 0n, 0n]),
      getCode: async () => "0x",
    });
    await expect(
      readDepositAddress(
        read(address.address),
        `0x${"99".repeat(20)}`,
        address,
      ),
    ).resolves.toMatchObject({
      factory: `0x${"99".repeat(20)}`,
      amount: 0n,
      deployed: false,
    });
    await expect(
      readDepositAddress(
        read(`0x${"77".repeat(20)}`),
        `0x${"99".repeat(20)}`,
        address,
      ),
    ).rejects.toThrow(/doesn’t match the deployment/);
  });
});

describe("the relayer sweeps the address once funds arrive", () => {
  const factory = getAddress(`0x${"16".repeat(20)}`);
  const pool = getAddress(`0x${"32".repeat(20)}`);
  const config = {
    chainId: 11155111,
    chainName: "Ethereum Sepolia",
    pool,
    relayerUrl: "https://relay.example/",
    walletDeployment: { depositAddresses: factory, positions: [] },
  } as unknown as Config;
  const address = fake(0);
  const info = {
    chainId: "11155111",
    pool,
    depositAddresses: { factory, expireDays: 30, pollSeconds: 30 },
  };
  const previous = getAddress(`0x${"98".repeat(20)}`);
  const current = {
    ...config,
    sealPool: {
      chainId: config.chainId,
      deploymentBlock: 1,
      positions: [],
      pool,
      depositAddressFactory: factory,
      previousDepositAddressFactory: previous,
    },
  };

  it("sends a manual sweep to the issuing factory and rejects unknown issuers", async () => {
    const sendTransaction = vi.fn(async () => ({ wait: async () => true }));
    const signer = {
      getAddress: async () => `0x${"11".repeat(20)}`,
      provider: {
        getNetwork: async () => ({ chainId: BigInt(config.chainId) }),
      },
      sendTransaction,
    } as unknown as Signer;
    const state = { address, amount: 1n, cap: 0n, deployed: false };
    for (const issuer of [previous, factory]) {
      await sweepFromWallet(signer, current, { ...state, factory: issuer });
      expect(sendTransaction).toHaveBeenLastCalledWith(
        expect.objectContaining({ to: issuer }),
      );
    }
    await expect(
      sweepFromWallet(signer, current, { ...state, factory: pool }),
    ).rejects.toThrow(/aren’t available/);
    expect(sendTransaction).toHaveBeenCalledTimes(2);
  });

  it("requires the relayer to name the active factory after a replacement", async () => {
    for (const offer of [
      undefined,
      { factory: previous },
      info.depositAddresses,
    ]) {
      const request = vi.fn(async () =>
        Response.json({
          ...info,
          stack: "hash-based",
          depositAddresses: offer,
        }),
      );
      const sweeper = await depositSweeper(current, request);
      expect(sweeper?.factory).toBe(
        offer?.factory === factory ? factory : undefined,
      );
      expect(request).toHaveBeenCalledTimes(1);
    }
  });
  const challenge = {
    admission: {
      token: `${Math.floor(Date.now() / 300_000)}.${"ab".repeat(32)}`,
      difficulty: 1,
      expiresAt: Math.floor(Date.now() / 1000) + 600,
    },
  };
  const status = (fields: Record<string, unknown> = {}) => ({
    address: address.address,
    state: "watching",
    expiresAt: 1_900_000_000,
    sweeps: 0,
    ...fields,
  });
  /** A relayer answering each path with the next of its replies, recording every request. */
  function relayer(replies: Record<string, Response[]>) {
    const sent: { url: string; init?: RequestInit }[] = [];
    const request = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        sent.push({ url: url.href, init });
        const next = replies[url.pathname]?.shift();
        return next ?? Response.json({ error: "Not found" }, { status: 404 });
      },
    ) as unknown as typeof fetch;
    return { request, sent };
  }

  it("is offered only for this deployment's own factory", () => {
    expect(depositSweeperFromInfo(config, info)).toEqual({
      factory,
      expireDays: 30,
    });
    for (const other of [
      { ...info, depositAddresses: null },
      { ...info, depositAddresses: { factory: `0x${"99".repeat(20)}` } },
      { ...info, pool: `0x${"99".repeat(20)}` },
      { ...info, chainId: "1" },
      undefined,
    ])
      expect(depositSweeperFromInfo(config, other)).toBeUndefined();
    expect(
      depositSweeperFromInfo({ ...config, relayerUrl: undefined }, info),
    ).toBeUndefined();
  });

  it("keeps recovered Aave addresses out of new registrations", async () => {
    const { request, sent } = relayer({});
    const terms = {
      ...address.terms,
      position: otherMode(address.terms.position),
    };
    await expect(
      registerDepositAddress(config, { ...address, terms }, request),
    ).rejects.toMatchObject({ reason: "unsupported_position" });
    expect(sent).toHaveLength(0);
  });

  it("registers the address by its terms alone, with admission work", async () => {
    const { request, sent } = relayer({
      "/relay/deposit-addresses": [
        Response.json(challenge, { status: 428 }),
        Response.json(status()),
      ],
    });
    const watched = await registerDepositAddress(config, address, request);
    expect(watched).toMatchObject({
      address: address.address,
      state: "watching",
    });
    expect(sent).toHaveLength(2);
    expect(sent[1].url).toBe("https://relay.example/relay/deposit-addresses");
    expect(new Headers(sent[1].init?.headers).get("x-seal-work")).toMatch(
      /^\d+\.[\da-f]{64}:[\da-f]{24}$/,
    );
    // Only the terms: no address, index, nonce, rescuer key or anything of the account.
    const body = JSON.parse(String(sent[1].init?.body));
    expect(body).toEqual(depositSweepRegistration(address));
    expect(Object.keys(body)).toEqual(["terms"]);
    expect(Object.keys(body.terms).sort()).toEqual(
      [
        "maxFee",
        "maxFeeBps",
        "position",
        "precommitment",
        "hint",
        "rescuer",
      ].sort(),
    );
    expect(body.terms.precommitment).toBe(toBeHex(5, 32));
    expect(body.terms.maxFee).toBe("3000000");
  });

  it("refuses a relayer that names another address, and says why it won't watch", async () => {
    const other = relayer({
      "/relay/deposit-addresses": [
        Response.json(status({ address: `0x${"77".repeat(20)}` })),
      ],
    });
    await expect(
      registerDepositAddress(config, address, other.request),
    ).rejects.toThrow(/unreadable deposit-address status/);
    const limited = relayer({
      "/relay/deposit-addresses": [
        Response.json(
          { error: "relayer text", reason: "client_limit" },
          { status: 429, headers: { "retry-after": "1" } },
        ),
      ],
    });
    const refused = await registerDepositAddress(
      config,
      address,
      limited.request,
    ).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(DepositSweepRefused);
    expect((refused as Error).message).toBe(
      "The relayer won’t watch more deposit addresses from this connection today.",
    );
    // A day's limit is not waited for, and the relayer's own words are never shown.
    expect(limited.sent).toHaveLength(1);
    const off = relayer({
      "/relay/deposit-addresses": [
        Response.json(
          { error: "relayer text", reason: "deposit_sweeps_off" },
          { status: 404 },
        ),
      ],
    });
    await expect(
      registerDepositAddress(config, address, off.request),
    ).rejects.toThrow("This relayer doesn’t sweep deposit addresses.");
  });

  it("waits out a write cooldown once, then registers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const { request, sent } = relayer({
        "/relay/deposit-addresses": [
          Response.json(
            { error: "Intent service cooldown." },
            { status: 429, headers: { "retry-after": "2" } },
          ),
          Response.json(status()),
        ],
      });
      const pending = registerDepositAddress(config, address, request);
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(pending).resolves.toMatchObject({ state: "watching" });
      expect(sent).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads the status first, and tells the relayer only when that is due", async () => {
    const path = `/relay/deposit-addresses/${address.address}`;
    const methods = (sent: { init?: RequestInit }[]) =>
      sent.map((s) => s.init?.method ?? "GET");
    // Told within the last day: its watch has almost all of its 30 days left.
    const known = relayer({
      [path]: [
        Response.json(
          status({ state: "received", amount: "800000000", fee: "3000000" }),
        ),
      ],
    });
    await expect(
      watchDepositAddress(config, address, 30, known.request),
    ).resolves.toMatchObject({
      state: "received",
      amount: 800_000_000n,
      fee: 3_000_000n,
    });
    expect(methods(known.sent)).toEqual(["GET"]);
    const unknown = relayer({
      [path]: [
        Response.json(
          { error: "x", reason: "not_registered" },
          { status: 404 },
        ),
      ],
      "/relay/deposit-addresses": [Response.json(status())],
    });
    await expect(
      watchDepositAddress(config, address, 30, unknown.request),
    ).resolves.toMatchObject({ state: "watching" });
    expect(methods(unknown.sent)).toEqual(["GET", "POST"]);
    await expect(
      depositSweepStatus(config, address.address, unknown.request),
    ).rejects.toBeInstanceOf(DepositSweepRefused);
  });

  it("renews the watch of an address it shows again, so a later deposit is swept too", async () => {
    const path = `/relay/deposit-addresses/${address.address}`;
    const now = Math.floor(Date.now() / 1000);
    const methods = (sent: { init?: RequestInit }[]) =>
      sent.map((s) => s.init?.method ?? "GET");
    // Swept three weeks ago and watched for nine more days: shown again, it is told again.
    const old = relayer({
      [path]: [
        Response.json(
          status({ state: "swept", sweeps: 1, expiresAt: now + 9 * 86_400 }),
        ),
      ],
      "/relay/deposit-addresses": [
        Response.json(
          status({ state: "swept", sweeps: 1, expiresAt: now + 30 * 86_400 }),
        ),
      ],
    });
    await expect(
      watchDepositAddress(config, address, 30, old.request),
    ).resolves.toMatchObject({ state: "swept", expiresAt: now + 30 * 86_400 });
    expect(methods(old.sent)).toEqual(["GET", "POST"]);
    // A swept address past its watch still reads "swept", and is no longer read: it registers anew.
    const lapsed = relayer({
      [path]: [
        Response.json(
          status({ state: "swept", sweeps: 2, expiresAt: now - 5 }),
        ),
      ],
      "/relay/deposit-addresses": [
        Response.json(status({ expiresAt: now + 30 * 86_400 })),
      ],
    });
    await expect(
      watchDepositAddress(config, address, 30, lapsed.request),
    ).resolves.toMatchObject({ state: "watching", sweeps: 0 });
    expect(methods(lapsed.sent)).toEqual(["GET", "POST"]);
    // A renewal that fails is left for the next showing while the address is still watched.
    const busy = relayer({
      [path]: [Response.json(status({ expiresAt: now + 9 * 86_400 }))],
      "/relay/deposit-addresses": [
        Response.json(
          { error: "x", reason: "watch_list_full" },
          { status: 507 },
        ),
      ],
    });
    await expect(
      watchDepositAddress(config, address, 30, busy.request),
    ).resolves.toMatchObject({
      state: "watching",
      expiresAt: now + 9 * 86_400,
    });
    // One that isn't watched any more says why it can't be.
    const full = relayer({
      [path]: [Response.json(status({ state: "expired", expiresAt: now - 5 }))],
      "/relay/deposit-addresses": [
        Response.json(
          { error: "x", reason: "watch_list_full" },
          { status: 507 },
        ),
      ],
    });
    await expect(
      watchDepositAddress(config, address, 30, full.request),
    ).rejects.toThrow(/watching as many deposit addresses/);
  });

  it("checks every field of a status", () => {
    const hash = `0x${"ab".repeat(32)}`;
    expect(
      parseDepositSweepStatus(
        status({
          state: "swept",
          sweptBy: "relayer",
          transactionHash: hash,
          amount: "5",
          fee: "1",
        }),
        address.address,
      ),
    ).toEqual({
      address: address.address,
      state: "swept",
      sweptBy: "relayer",
      transactionHash: hash,
      amount: 5n,
      fee: 1n,
      expiresAt: 1_900_000_000,
      sweeps: 0,
    });
    for (const bad of [
      status({ state: "lost" }),
      status({ amount: "-1" }),
      status({ amount: "01" }),
      status({ transactionHash: "0x12" }),
      status({ reason: "<script>" }),
      status({ sweptBy: "someone" }),
      status({ expiresAt: "soon" }),
      status({ sweeps: -1 }),
      status({ sweeps: undefined }),
      null,
    ])
      expect(() => parseDepositSweepStatus(bad, address.address)).toThrow();
  });

  it("says where the deposit is: watched, received, being swept, in the balance", () => {
    const text = (fields: Record<string, unknown>) =>
      depositSweepText(
        parseDepositSweepStatus(status(fields), address.address),
        usdc,
      );
    expect(text({})).toBe(
      "The relayer is watching this address. If you’ve already sent funds, check the network in your sending wallet.",
    );
    expect(
      text({ state: "received", amount: "800000000", fee: "3000000" }),
    ).toBe("Received 800 USDC. The relayer is preparing the sweep.");
    expect(
      text({
        state: "received",
        amount: "1000000",
        fee: "20000",
        reason: "fee_below_cost",
      }),
    ).toBe(
      "Received 1 USDC. Its fee doesn’t cover the gas to sweep it right now. Sweep it from your wallet, or the relayer sweeps it once gas is cheaper.",
    );
    expect(text({ state: "sweeping", amount: "800000000" })).toBe(
      "Received 800 USDC. The relayer is sweeping it into your private balance now.",
    );
    expect(
      text({
        state: "swept",
        sweptBy: "relayer",
        amount: "800000000",
        fee: "3000000",
      }),
    ).toBe(
      "Swept into your private balance: 797 USDC after the 3 USDC fee. It shows once your account syncs.",
    );
    expect(text({ state: "swept", sweptBy: "other" })).toBe(
      "Swept into your private balance. It shows once your account syncs.",
    );
    expect(text({ state: "failed", amount: "800000000" })).toBe(
      "Received 800 USDC. The relayer couldn’t sweep it. Sweep it from your wallet for gas only.",
    );
    expect(text({ state: "expired" })).toMatch(/stopped watching/);
  });
});

describe("which address is shown", () => {
  type Chain = Record<number, Partial<Omit<DepositAddressState, "address">>>;
  /** A chain of deposit addresses, recording the indices read. */
  function chain(states: Chain = {}) {
    const reads: number[] = [];
    return {
      reads,
      derive: async (index: number) => fake(index),
      read: async (address: DepositAddress) => {
        reads.push(address.index);
        return {
          factory: `0x${"99".repeat(20)}`,
          address,
          amount: 0n,
          cap: 0n,
          deployed: false,
          ...states[address.index],
        };
      },
    };
  }
  const swept = { deployed: true };
  const funded = { amount: 50_000_000n, cap: 1_000_000n };
  const indices = (states: DepositAddressState[]) =>
    states.map((state) => state.address.index);

  it("is address 0 on every device, before and after it is funded and swept", async () => {
    for (const state of [{}, funded, swept, { ...funded, ...swept }]) {
      const found = await findExchangeDepositAddress(chain({ 0: state }));
      expect(found.index).toBe(0);
      expect(found.shown!.address.index).toBe(0);
      expect(indices(found.waiting)).toEqual("amount" in state ? [0] : []);
    }
  });

  it("keeps the swept ETH address until the user requests the next one", async () => {
    expect(takesEth(weth)).toBe(true);
    expect(takesEth(usdc)).toBe(false);
    // 0 and 1 were swept; 2 holds ETH that no sweep has taken yet, and still takes more.
    const found = await findExchangeDepositAddress({
      ...chain({ 0: swept, 1: swept, 2: funded }),
      rotate: true,
    });
    expect(found.index).toBe(2);
    expect(found.shown!.address.index).toBe(2);
    expect(found.previous?.index).toBe(1);
    expect(indices(found.waiting)).toEqual([2]);
    // A polling pass keeps the receipt tied to the same address.
    const polled = chain({ 0: swept, 1: swept, 2: swept });
    const options = {
      ...polled,
      rotate: true,
      current: 2,
      only: [],
    };
    const completed = await findExchangeDepositAddress(options);
    expect(completed.shown?.address.index).toBe(2);
    expect(completed.shown?.deployed).toBe(true);
    expect(polled.reads).toEqual([2]);
    polled.reads.length = 0;
    const next = await findExchangeDepositAddress({
      ...options,
      advance: true,
    });
    expect(next.index).toBe(3);
    expect([...polled.reads].sort((a, b) => a - b)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7,
    ]);
  });

  it("finds funds at any address through the gap, each window read at once", async () => {
    let open = 0;
    let most = 0;
    const source = chain({ 4: funded, 7: { ...funded, ...swept } });
    const found = await findExchangeDepositAddress({
      derive: source.derive,
      read: async (address) => {
        most = Math.max(most, ++open);
        await new Promise((done) => setTimeout(done, 1));
        open--;
        return source.read(address);
      },
    });
    expect(found.shown!.address.index).toBe(0);
    expect(indices(found.waiting)).toEqual([4, 7]);
    // 0 to 4, then to 9 past address 4, then to 12 past address 7: three reads of five at most.
    expect([...source.reads].sort((a, b) => a - b)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
    expect(most).toBe(5);
  });

  it("waits for a sweep to finalize before a sixth ETH address in a row", async () => {
    const all = { 0: swept, 1: swept, 2: swept, 3: swept, 4: swept };
    const final: Chain = {};
    const options = {
      ...chain(all),
      readFinalized: async (address: DepositAddress) =>
        chain(final).read(address),
      rotate: true,
      advance: true,
      current: 0,
    };
    const held = await findExchangeDepositAddress(options);
    expect(held.shown).toBeUndefined();
    expect(held.index).toBe(0);
    final[0] = swept;
    const moved = await findExchangeDepositAddress(options);
    expect(moved.shown!.address.index).toBe(5);
    expect(moved.index).toBe(5);
  });

  it("polls only the addresses with funds and the one shown", async () => {
    const source = chain({ 3: funded });
    const found = await findExchangeDepositAddress({
      ...source,
      current: 1,
      only: [3],
    });
    expect(source.reads.sort()).toEqual([1, 3]);
    expect(found.shown!.address.index).toBe(1);
    expect(indices(found.waiting)).toEqual([3]);
  });
});

describe("the address this browser shows, kept for the next opening", () => {
  const slot = depositAddressSlot(
    `0x${"16".repeat(20)}`,
    { id: `0x${"22".repeat(20)}` },
    { maxFee: 3_000_000n, maxFeeBps: 200 },
  );
  async function browser() {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
    });
    const key = () =>
      crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
        "encrypt",
        "decrypt",
      ]);
    return {
      storage,
      account: {
        storageKey: "seal:account:v1:1:test:0xabc",
        encryptionKey: await key(),
      },
      other: {
        storageKey: "seal:account:v1:1:test:0xabc",
        encryptionKey: await key(),
      },
    };
  }

  it("keeps the index and the address, encrypted with the account's key", async () => {
    const { storage, account, other } = await browser();
    try {
      expect(await shownDepositAddress(account, slot)).toBeUndefined();
      await saveShownDepositAddress(account, slot, {
        index: 0,
        address: fake(0).address,
      });
      expect(await shownDepositAddress(account, slot)).toEqual({
        index: 0,
        address: fake(0).address,
      });
      // One record per account, which names no address, position or index.
      expect([...storage.keys()]).toEqual([
        "seal:deposit-addresses:v1:seal:account:v1:1:test:0xabc",
      ]);
      const [record] = [...storage.values()];
      expect(Object.keys(JSON.parse(record)).sort()).toEqual(["data", "iv"]);
      expect(record.toLowerCase()).not.toContain(
        fake(0).address.slice(2).toLowerCase(),
      );
      expect(record).not.toContain("22".repeat(20));
      // Another key, or a changed record, opens nothing: the address is derived again.
      expect(await shownDepositAddress(other, slot)).toBeUndefined();
      const [name] = [...storage.keys()];
      const { iv, data } = JSON.parse(record);
      storage.set(
        name,
        JSON.stringify({
          iv,
          data: data.slice(0, -2) + (data.endsWith("00") ? "01" : "00"),
        }),
      );
      expect(await shownDepositAddress(account, slot)).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("never moves back, and keeps each position's address apart", async () => {
    const { account } = await browser();
    try {
      const elsewhere = depositAddressSlot(
        `0x${"16".repeat(20)}`,
        { id: `0x${"33".repeat(20)}` },
        { maxFee: 3_000_000n, maxFeeBps: 200 },
      );
      await saveShownDepositAddress(account, slot, {
        index: 2,
        address: fake(2).address,
      });
      await saveShownDepositAddress(account, elsewhere, {
        index: 0,
        address: fake(7).address,
      });
      // A tab that had not moved on yet saves the address it still shows.
      await saveShownDepositAddress(account, slot, {
        index: 0,
        address: fake(0).address,
      });
      expect(await shownDepositAddress(account, slot)).toEqual({
        index: 2,
        address: fake(2).address,
      });
      expect(await shownDepositAddress(account, elsewhere)).toEqual({
        index: 0,
        address: fake(7).address,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("remembers when the viewer cleared a reusable address's last receipt", async () => {
    const { account } = await browser();
    const address = { index: 0, address: fake(0).address };
    try {
      await saveShownDepositAddress(account, slot, address);
      await saveShownDepositAddress(account, slot, {
        ...address,
        acknowledgedSweep: 1,
      });
      await saveShownDepositAddress(account, slot, address);
      expect(await shownDepositAddress(account, slot)).toEqual({
        ...address,
        acknowledgedSweep: 1,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/** Optional independent CREATE plan. No changes to the pool's order, nonces or listing batch. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  Contract,
  ContractFactory,
  TypedDataEncoder,
  ZeroAddress,
  concat,
  getAddress,
  getBytes,
  getCreateAddress,
  id,
  keccak256,
  toBeHex,
  toUtf8Bytes,
  zeroPadBytes,
  zeroPadValue,
  type TransactionReceipt,
  type TransactionRequest,
} from "ethers";
import {
  INITIAL_MARGIN_FEE_BPS,
  marginNetworks,
  type MarginDeployment,
} from "../../apps/shared/margin-markets.ts";
import { MAX_INITCODE_BYTES, MAX_RUNTIME_BYTES } from "./seal-deployment.ts";
import type { SealArtifact } from "./seal-artifacts.ts";
import type { ProductionProfile } from "./production-profile.ts";
import { sha256Hex } from "./deploy-plan.ts";

export const marginPins = {
  MarginFees:
    "0x4982c9e82a449f560dcb37f151c64e197fd514c62f143f891b2d182733379669",
  SealPublicMarginAdapter:
    "0xaba3a904f9f22603657b7d938674ef073987991a0342c6c904be7602688997d6",
  SealPoolMarginAdapter:
    "0x6edc7abb2955f27a44028225b6065130dc695791b5f9b93a497f01c6279074fc",
  SealMarginSponsor:
    "0x1ee57c0048dd4ad197633054914570e082b5540719a84d27ec0f22a68b22197f",
};
const children = {
  SealMarginAccount:
    "0xfe245415823cebeb0941859bc4138e597fff4f7d0b2c025a175ba7cc3d3057ca",
  MarginLidoStaking:
    "0x1904f0273ec5fa2e37e17744be63747157a749cfe2f08a46262f558199f78263",
};
const v3Pins = {
  1: [
    "0x4d7b8525cd5d14343fa67a732fba5b24cddba11620ca88392f4ec6c52f91fd69",
    "0x06148f47d0f41a68d3bc970030a7150e5d608cfbc28d372440a2e41ce543d92b",
  ],
  8453: [
    "0x95707a4ac71f20181a63ef7d180e3c625be5d20fc8f6f980befa966bad568132",
    "0xceb5b8bc35e09fc64b1c48c6b920e0d2e37d5710e4f3ef214e1a81f75acee51e",
  ],
};
type Creation = keyof typeof marginPins;
const roles = Object.keys(marginPins) as Creation[];
const pins = { ...marginPins, ...children };
type Artifact = keyof typeof pins;
type Artifacts = Record<Artifact, SealArtifact>;

export function marginPlanDigest(
  target: ProductionProfile,
  pool: string,
  commit: string,
) {
  return sha256Hex(
    JSON.stringify({
      profile: target.planSha256(commit),
      pool: getAddress(pool),
      pins,
      initialFeeBps: INITIAL_MARGIN_FEE_BPS,
      market: marginNetworks[target.chainId],
      v3: v3Pins[target.chainId],
    }),
  );
}

export async function readMarginArtifacts(root: string) {
  const artifacts = {} as Artifacts;
  for (const name of Object.keys(pins) as Artifact[]) {
    const artifact: SealArtifact = JSON.parse(
      await readFile(
        join(
          root,
          "seal-pool/packages/contracts/out",
          name + ".sol",
          name + ".json",
        ),
        "utf8",
      ),
    );
    assert.equal(
      artifact.ast.absolutePath,
      "src/contracts/margin/" + name + ".sol",
    );
    assert.equal(
      keccak256(artifact.bytecode.object),
      pins[name],
      name + " creation code changed",
    );
    assert.deepEqual(artifact.bytecode.linkReferences ?? {}, {});
    artifacts[name] = artifact;
  }
  return artifacts;
}

/** The pinned adapters inherit EIP712. The first seven immutable slots in
 * these solc artifacts belong to that base contract, in declaration order. */
function domain(name: string, chainId: number, verifyingContract: string) {
  const short = (s: string) =>
    concat([zeroPadBytes(toUtf8Bytes(s), 31), toBeHex(s.length, 1)]);
  return [
    TypedDataEncoder.hashDomain({
      name,
      version: "1",
      chainId,
      verifyingContract,
    }),
    toBeHex(chainId),
    verifyingContract,
    id(name),
    id("1"),
    short(name),
    short("1"),
  ];
}
function runtime(artifact: SealArtifact, values: string[]) {
  const bytes = getBytes(artifact.deployedBytecode.object);
  assert.ok(bytes.length > 0 && bytes.length <= MAX_RUNTIME_BYTES);
  const refs = artifact.deployedBytecode.immutableReferences!;
  const ids = Object.keys(refs)
    .map(Number)
    .sort((a, b) => a - b);
  assert.equal(values.length, ids.length, "Unexpected margin immutable layout");
  ids.forEach((key, i) => {
    assert.ok(refs[key].length);
    for (const { start, length } of refs[key]) {
      assert.ok(length === 32 && start >= 0 && start + length <= bytes.length);
      bytes.set(getBytes(zeroPadValue(values[i], 32)), start);
    }
  });
  return keccak256(bytes);
}

/** All constructor arguments are checked from the four original transactions,
 * including in wallet builds where no compiler output is available. */
export function marginLayout(
  target: ProductionProfile,
  pool: string,
  deployer: string,
  firstNonce: number,
) {
  const market = marginNetworks[target.chainId];
  assert.equal(target.aavePool, getAddress(market.aave));
  for (const symbol of ["WETH", "wstETH", "USDC"] as const) {
    assert.equal(
      getAddress(
        target.profile.assets.find((asset) => asset.symbol === symbol)!.address,
      ),
      market[symbol],
    );
  }
  const addresses = new Map<string, string>();
  roles.forEach((role, i) =>
    addresses.set(
      role,
      getCreateAddress({ from: deployer, nonce: firstNonce + i }),
    ),
  );
  const at = (name: string) => {
    const addr = addresses.get(name);
    assert.ok(addr, "Unknown margin role");
    return addr;
  };
  const fees = at("MarginFees");
  const walletAdapter = at("SealPublicMarginAdapter");
  const poolAdapter = at("SealPoolMarginAdapter");
  const sponsor = at("SealMarginSponsor");
  const weth = market.stake ? market.WETH : ZeroAddress;
  const wst = market.stake ? market.wstETH : ZeroAddress;
  const args: Record<Creation, (string | bigint)[]> = {
    MarginFees: [target.poolManager, BigInt(INITIAL_MARGIN_FEE_BPS)],
    SealPublicMarginAdapter: [
      pool,
      market.aave,
      market.factory,
      fees,
      weth,
      wst,
    ],
    SealPoolMarginAdapter: [pool, market.aave, market.factory, fees, wst],
    SealMarginSponsor: [market.USDC, walletAdapter, poolAdapter],
  };
  const descendants = new Map<string, string[]>();
  for (const adapter of [walletAdapter, poolAdapter]) {
    const implementation = getCreateAddress({ from: adapter, nonce: 1 });
    descendants.set(
      adapter,
      market.stake
        ? [implementation, getCreateAddress({ from: implementation, nonce: 1 })]
        : [implementation],
    );
  }
  return {
    at,
    args,
    descendants,
    fees,
    sponsor,
    walletAdapter,
    poolAdapter,
    weth,
    wst,
    market,
  };
}

export function marginPlan(
  artifacts: Artifacts,
  target: ProductionProfile,
  pool: string,
  deployer: string,
  firstNonce: number,
  chainId: number = target.chainId,
) {
  const {
    at,
    args,
    descendants,
    fees,
    sponsor,
    walletAdapter,
    poolAdapter,
    weth,
    wst,
    market,
  } = marginLayout(target, pool, deployer, firstNonce);
  const runtimes = new Map([
    [fees, runtime(artifacts.MarginFees, [target.poolManager])],
  ]);
  runtimes.set(
    sponsor,
    runtime(artifacts.SealMarginSponsor, [
      market.USDC,
      walletAdapter,
      poolAdapter,
    ]),
  );
  for (const [
    adapter,
    [implementation, staking = ZeroAddress],
  ] of descendants) {
    if (market.stake)
      runtimes.set(staking, runtime(artifacts.MarginLidoStaking, [weth, wst]));
    runtimes.set(
      implementation,
      runtime(artifacts.SealMarginAccount, [
        adapter,
        market.aave,
        market.factory,
        weth,
        wst,
        staking,
      ]),
    );
    const wallet = adapter === walletAdapter;
    const extra = wallet
      ? [pool, market.aave, market.factory, fees, implementation]
      : [pool, fees, implementation, market.WETH];
    runtimes.set(
      adapter,
      runtime(
        wallet
          ? artifacts.SealPublicMarginAdapter
          : artifacts.SealPoolMarginAdapter,
        [
          ...domain(
            wallet ? "SEAL Public Margin" : "SEAL Pool Margin",
            chainId,
            adapter,
          ),
          ...extra,
        ],
      ),
    );
  }
  const codeHashes = Object.fromEntries(runtimes);
  return {
    at,
    args,
    runtimes,
    descendants,
    async deploy(
      submit: (
        name: string,
        kind: "deploy",
        tx: TransactionRequest,
      ) => Promise<TransactionReceipt>,
    ) {
      let fromBlock = 0;
      const creationTxs: string[] = [];
      for (const name of roles) {
        const artifact = artifacts[name];
        const factory = new ContractFactory(
          artifact.abi,
          artifact.bytecode.object,
        );
        const tx = await factory.getDeployTransaction(...args[name]);
        assert.ok(getBytes(tx.data).length <= MAX_INITCODE_BYTES);
        const receipt = await submit(name, "deploy", tx);
        assert.equal(receipt.contractAddress, at(name));
        creationTxs.push(receipt.hash);
        if (!fromBlock) fromBlock = receipt.blockNumber;
      }
      const config: MarginDeployment = {
        walletAdapter,
        poolAdapter,
        fees,
        sponsor,
        fromBlock,
        creationTxs,
        codeHashes,
        open: true,
      };
      return { config };
    },
  };
}

/** All dependencies are supplied by the reviewed network profile and the
 * existing pool. No address comes from a relayer or an RPC discovery service. */
export async function verifyMarginDependencies(
  rpc: import("ethers").ContractRunner & {
    getCode(address: string, at: number): Promise<string>;
  },
  target: ProductionProfile,
  pool: string,
  poolHash: string,
  blockTag: number,
) {
  const m = marginNetworks[target.chainId];
  const contract = new Contract(
    pool,
    [
      "function POOL_MANAGER() view returns (address)",
      "function weth() view returns (address)",
      "function aavePool() view returns (address)",
    ],
    rpc,
  );
  const at = { blockTag };
  assert.notEqual(getAddress(pool), ZeroAddress);
  const [code, manager, weth, market, factory, quoter] = await Promise.all([
    rpc.getCode(pool, blockTag),
    contract.POOL_MANAGER(at),
    contract.weth(at),
    contract.aavePool(at),
    rpc.getCode(m.factory, blockTag),
    rpc.getCode(m.quoter, blockTag),
  ]);
  assert.equal(keccak256(code), poolHash, "Wrong SEAL pool runtime");
  assert.equal(manager, target.poolManager);
  assert.equal(weth, m.WETH);
  assert.equal(market, m.aave);
  assert.deepEqual(
    [keccak256(factory), keccak256(quoter)],
    v3Pins[target.chainId],
    "Unexpected Uniswap V3 runtime",
  );
}

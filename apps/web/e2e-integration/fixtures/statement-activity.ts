/**
 * The activity of hash-based-aml.spec.ts, run in its own Node process (the pinned prover is an ES
 * module that Playwright's loader can't import): two USDC deposits, a reclaimable payment and a
 * direct payment to a fresh account, and a withdrawal to the funding wallet, all from the account
 * of `SEAL_WORDS`, with the private key `SEAL_KEY` paying gas. Reads `SEAL_APP_INTEGRATION`.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { JsonRpcProvider, Wallet, parseUnits } from "ethers";
import { PositionWallet, createRootPhrase, nodeProve, type StarkHelpers } from "@seal-pool/sdk/stark";

const environment = JSON.parse(readFileSync(process.env.SEAL_APP_INTEGRATION!, "utf8"));
const seal = environment.config.sealPool;
const root = resolve(import.meta.dirname, "../../../..");
const pkg = join(root, "releases/prover/seal-wasm/pkg/");
const helpers = await import(pathToFileURL(join(pkg, "seal_wasm.js")).href);
helpers.initSync({ module: readFileSync(join(pkg, "seal_wasm_bg.wasm")) });
const rpc = new JsonRpcProvider(environment.rpcUrl, environment.config.chainId, { staticNetwork: true, cacheTimeout: -1 });
rpc.pollingInterval = 250;
const signer = new Wallet(process.env.SEAL_KEY!, rpc);
const wallet = (words: string) =>
  new PositionWallet({
    chainId: BigInt(environment.config.chainId),
    pool: seal.pool,
    deploymentBlock: seal.deploymentBlock,
    positions: seal.positions,
    adapters: {
      intent: seal.intentAdapter,
      rfq: seal.rfqAdapter,
      convert: seal.convertAdapter,
      deposit: seal.depositAdapter,
      depositAddressFactory: seal.depositAddressFactory,
    },
    rpc,
    words,
    helpers: helpers as StarkHelpers,
    prove: nodeProve(helpers),
    save: async () => {},
  });
const usdc = seal.positions.find((p: { symbol: string; mode: string }) => p.symbol === "USDC" && p.mode === "idle");
const alice = wallet(process.env.SEAL_WORDS!);
const bob = wallet(createRootPhrase());
await alice.deposit(signer, usdc.id, parseUnits("1000", 6), 1n);
await alice.deposit(signer, usdc.id, parseUnits("500", 6), 1n);
await alice.transfer(signer, usdc.id, parseUnits("100", 6), bob.paymentAddress());
await alice.directSend(signer, usdc.id, parseUnits("50", 6), bob.paymentAddress());
await alice.withdraw(signer, usdc.id, parseUnits("200", 6), signer.address, 1n);
rpc.destroy();

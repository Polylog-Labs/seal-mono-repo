// Use a disposable Sepolia fork, the actual wallet codec and the pinned prover.
// No transaction in this test is signed for or sent to a public RPC.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  JsonRpcProvider,
  Contract,
  parseEther,
  parseUnits,
  toQuantity,
} from "ethers";
import { chromium } from "playwright";
import {
  createRootPhrase,
  nodeProve,
  PositionWallet,
} from "@seal-pool/sdk/stark";
import { resolveAnvil, startAnvil } from "../../../scripts/lib/deploy-chain.ts";
import { freePort } from "../../../scripts/lib/local-postgres.ts";
import { deployLocalSealPool } from "../../../scripts/lib/seal-deployment.ts";
import {
  checkNetwork,
  loadProver,
  configured,
  assetPosition,
  type Deployment,
  rpcUrl,
  sepolia,
  status,
} from "../server/funding.ts";
import { operator } from "../server/operator.ts";
import { tester } from "../server/tester.ts";
import { Inventory } from "../server/inventory.ts";

import profile from "../../../seal-pool/packages/contracts/deployments/profiles/position-sepolia.json" with { type: "json" };
import { assets } from "../work.ts";

const root = process.cwd();
const scratch = mkdtempSync(join(tmpdir(), "seal-links-fork-"));
const home = join(scratch, "anvil");
mkdirSync(home, { mode: 0o700 });
// Follow the same finalized anchor as scripts/tests/integration/sepolia-aave-fork.ts.
// Recent archive windows often exclude a fixed historical block.
async function anchor() {
  const source = new JsonRpcProvider(rpcUrl, sepolia, { staticNetwork: true });
  try {
    assert.equal(BigInt(await source.send("eth_chainId", [])), BigInt(sepolia));
    const block = await source.getBlock("finalized");
    assert(block?.hash);
    return { forkBlock: block.number, forkHash: block.hash };
  } finally {
    source.destroy();
  }
}
const { forkBlock, forkHash } = await anchor();
const chain = await startAnvil({
  ...resolveAnvil(),
  forkUrl: rpcUrl,
  forkBlock,
  chainId: sepolia,
  hardfork: "prague",
  port: await freePort(),
  extraArgs: ["--silent"],
  env: { PATH: process.env.PATH, HOME: home },
});
const rpc = new JsonRpcProvider(chain.url, sepolia, {
  staticNetwork: true,
  cacheTimeout: -1,
});
rpc.pollingInterval = 150;
const cleanup: (() => void)[] = [];
try {
  assert.equal(new URL(chain.url).hostname, "127.0.0.1");
  assert.match(await rpc.send("web3_clientVersion", []), /anvil/i);
  assert.equal((await rpc.getBlock(forkBlock))?.hash, forkHash);
  console.log("Local Sepolia fork", forkBlock, forkHash);
  const { config } = await deployLocalSealPool(rpc, root, {
    listings: assets.map((symbol) => ({
      symbol,
      address: assetPosition(configured as Deployment, symbol).token,
      decimals: 6,
      modes: ["idle" as const],
    })),
  });
  await checkNetwork(rpc, config);
  await assert.rejects(checkNetwork(rpc, { ...config, chainId: 1 }), /Sepolia/);
  await assert.rejects(
    checkNetwork(rpc, { ...config, codeHashes: {} }),
    /pool/,
  );
  const faucet = new Contract(
    profile.mockAave.faucet,
    ["function mint(address,address,uint256) returns (uint256)"],
    await rpc.getSigner(1),
  );
  const amount = "10.123456";
  const units = parseUnits(amount, 6);
  for (const asset of assets) {
    const dir = join(scratch, asset);
    const { token, position } = assetPosition(config, asset);
    const port = await freePort();
    const ops = operator(dir, config, chain.url, port).listen(
      port,
      "127.0.0.1",
    );
    await once(ops, "listening");
    cleanup.push(() => ops.close());
    const browser = await chromium.launch({ headless: true });
    try {
      const operatorPage = await browser.newPage();
      await operatorPage.goto("http://127.0.0.1:" + port);
      await operatorPage.locator("#preview:enabled").waitFor();
      assert.equal(await operatorPage.inputValue("#count"), "50");
      const address = status(dir, config.pool).address;
      assert.equal(await operatorPage.textContent("#address"), address);
      await rpc.send("anvil_setBalance", [
        address,
        toQuantity(parseEther("2")),
      ]);
      await operatorPage.fill("#count", "1");
      await operatorPage.selectOption("#asset", asset);
      await operatorPage.fill("#amount", amount);
      await operatorPage.click("#preview");
      await operatorPage.locator("#review").waitFor();
      assert.equal(
        await operatorPage.textContent("#required"),
        amount + " test " + asset,
      );
      assert.equal(await operatorPage.textContent("#token"), token);
      assert.equal(await operatorPage.isVisible("#confirm"), false);
      await (await faucet.mint(token, address, units)).wait();
      await operatorPage.click("#preview");
      await operatorPage.locator("#confirm").waitFor();
      assert.equal(await rpc.getTransactionCount(address), 0);
      console.log("Operator previewed one", asset, "payment");
      await operatorPage.click("#confirm");
      await operatorPage.waitForFunction(
        () =>
          /All transfers confirmed|Check the balance|Waiting for a previous/.test(
            document.querySelector("#status")!.textContent ?? "",
          ),
        undefined,
        { timeout: 900_000 },
      );
      assert.equal(
        await operatorPage.textContent("#status"),
        "All transfers confirmed.",
      );
      assert.equal(status(dir, config.pool).prepared, 1);
      assert.equal(await rpc.getTransactionCount(address), 3);
      const erc20 = new Contract(
        token,
        ["function allowance(address,address) view returns(uint256)"],
        rpc,
      );
      assert.equal(await erc20.allowance(address, config.pool), 0n);
      await operatorPage.reload();
      await operatorPage.getByText("All transfers confirmed.").waitFor();
      assert(!(await operatorPage.isVisible("#preview")));
      await operatorPage.close();
      const inventory = new Inventory(join(dir, "inventory.sqlite"), 12);
      const publicPort = await freePort();
      const origin = "http://127.0.0.1:" + publicPort;
      const app = tester(inventory, origin).listen(publicPort, "127.0.0.1");
      cleanup.push(() => {
        app.close();
        inventory.close();
      });
      await once(app, "listening");
      const page = await browser.newPage();
      await page.goto(origin);
      await page
        .getByText(amount + " test " + asset, { exact: true })
        .waitFor();
      await page.click("#start");
      await page.locator("#claim").waitFor({ timeout: 120_000 });
      const fragment = new URL(
        (await page.locator("#claim").getAttribute("href"))!,
      ).hash;
      assert.equal(inventory.status(Date.now()).remaining, 0);
      const codec = await import(
        new URL("../dist/codec/links.mjs", import.meta.url).href
      );
      const { file } = codec.readPaymentLinkHash(fragment);
      assert.equal(file.chainId, sepolia);
      assert.equal(file.pool.toLowerCase(), config.pool.toLowerCase());
      assert.equal(file.kind, "link");
      assert.equal(file.position, position);
      assert.equal(BigInt(file.shares), units);
      console.log(
        "Browser received a confirmed link. Importing in a separate SDK account",
      );
      const prover = await loadProver();
      const receiver = new PositionWallet({
        chainId: BigInt(sepolia),
        pool: config.pool,
        positions: config.positions,
        deploymentBlock: config.deploymentBlock,
        rpc,
        helpers: prover,
        prove: nodeProve(prover),
        words: createRootPhrase(),
        save: async () => {},
      });
      const balance = async () =>
        (await receiver.balances()).find((b) => b.position.id === position)!
          .shares;
      assert.equal(await balance(), 0n);
      await receiver.importPayment(file);
      await receiver.claim(await rpc.getSigner(2), file.commitment);
      assert.equal(await balance(), units);
      console.log("Confirmed claim, balance grew from 0 to", amount, asset);
    } finally {
      await browser.close();
    }
  }
} finally {
  cleanup.reverse().forEach((fn) => fn());
  rpc.destroy();
  await chain.stop();
  rmSync(scratch, { recursive: true, force: true });
}

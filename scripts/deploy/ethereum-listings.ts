/** Print an unsigned Safe Transaction Builder file for the reviewed Ethereum pool. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import ethereum from "../../seal-pool/packages/contracts/deployments/profiles/ethereum.json" with { type: "json" };
import { connect } from "../lib/deploy-chain.ts";
import { ethereumListingBatch } from "../lib/ethereum-listings.ts";

const { values } = parseArgs({ options: { deployment: { type: "string" } } });
assert.ok(
  values.deployment,
  "Pass --deployment with the reviewed Ethereum configuration file",
);
const { sealPool } = JSON.parse(await readFile(values.deployment, "utf8"));
const rpc = connect(process.env.ETHEREUM_MAINNET_RPC ?? ethereum.publicRpc);
try {
  console.log(
    JSON.stringify(await ethereumListingBatch(rpc, sealPool), null, 2),
  );
} finally {
  rpc.destroy();
}

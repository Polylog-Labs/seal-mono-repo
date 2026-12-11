import * as ethersV6 from "ethers";
import { Contract } from "ethers";
import * as utils from "ethers";
import type { BigNumberish } from "ethers";
import type * as providers from "ethers";

const BALANCE_SLOT_SEARCH_LIMIT = 128;
const TOKEN_ABI = ["function balanceOf(address) view returns (uint256)"];

export function assertLocalRpc(rpc: string) {
  const url = new URL(rpc);
  if (
    url.protocol !== "http:" ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    throw new Error("Rehearsals require a plain loopback HTTP RPC URL");
}

async function assertLocalAnvil(
  provider: providers.JsonRpcProvider,
  rpc: string,
) {
  assertLocalRpc(rpc);
  if (new URL(provider._getConnection().url).href !== new URL(rpc).href)
    throw new Error("Funding provider does not match the local RPC");
  if (
    !(await provider.send("web3_clientVersion", []))
      .toLowerCase()
      .includes("anvil")
  )
    throw new Error("Local funding requires Anvil");
  await provider.send("anvil_nodeInfo", []);
}

// Like Foundry's deal(token, account, value), applied only to a local Anvil node.
// Restore every unsuccessful probe before testing another storage location.
export async function fundLocalToken(
  provider: providers.JsonRpcProvider,
  rpc: string,
  token: string,
  account: string,
  amount: BigNumberish,
) {
  await assertLocalAnvil(provider, rpc);
  const value = utils.toBeHex(ethersV6.toBeHex(ethersV6.getBigInt(amount)), 32);
  const contract = new Contract(token, TOKEN_ABI, provider);
  if ((await contract.balanceOf(account)) === BigInt(amount)) return;
  for (let slot = 0; slot < BALANCE_SLOT_SEARCH_LIMIT; ++slot) {
    const location = utils.keccak256(
      utils.AbiCoder.defaultAbiCoder().encode(
        ["address", "uint256"],
        [account, slot],
      ),
    );
    const previous = await provider.getStorage(token, location);
    await provider.send("anvil_setStorageAt", [token, location, value]);
    let matched = false;
    try {
      matched = (await contract.balanceOf(account)) === BigInt(amount);
    } finally {
      if (!matched)
        await provider.send("anvil_setStorageAt", [token, location, previous]);
    }
    if (matched) return;
  }
  throw new Error(
    "Token balance storage could not be identified on the local fork",
  );
}

/** Top up to a minimum, preserving any existing balance above that minimum. */
export async function topUpLocalEth(
  provider: providers.JsonRpcProvider,
  rpc: string,
  account: string,
  minimum: BigNumberish,
) {
  await assertLocalAnvil(provider, rpc);
  if ((await provider.getBalance(account)) >= ethersV6.getBigInt(minimum))
    return;
  await provider.send("anvil_setBalance", [account, utils.toQuantity(minimum)]);
  if ((await provider.getBalance(account)) < ethersV6.getBigInt(minimum))
    throw new Error("Local ETH top-up could not be verified");
}

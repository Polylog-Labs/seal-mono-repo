/**
 * Point an ENS name at the published site release, so the app opens at `<name>.limo` and in
 * ENS-aware browsers with no server of ours in the path (EIP-1577 contenthash).
 *
 *   node --experimental-strip-types scripts/mirror/publish-ens.ts \
 *     [--name sealpool.eth] [--cid bafy…] [--rpc https://…] [--broadcast]
 *
 * The name and CID default to `releases/site/release.json` (`ens`, `cid`); the RPC to
 * `SEAL_ENS_RPC_URL`. ENS lives on Ethereum mainnet; Sepolia works for a rehearsal.
 *
 * A dry run by default: it reads the name's owner, resolver and current contenthash, and prints
 * the transaction it would send. Nothing is signed. `--broadcast` sends it, signed by
 * `SEAL_ENS_OWNER_KEY`: the private key of the name's owner, or of an account its resolver
 * accepts. The call is simulated first, so a key that may not set the record sends nothing.
 */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  Contract,
  JsonRpcProvider,
  Wallet,
  ZeroAddress,
  getAddress,
  namehash,
} from "ethers";
import { contenthashCid, ipfsContenthash } from "../lib/mirror.ts";

/** The ENS registry, at the same address on mainnet and Sepolia. */
const REGISTRY = "0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e";
const CHAINS: Record<string, string> = {
  "1": "Ethereum mainnet",
  "11155111": "Sepolia",
};

const repository = resolve(import.meta.dirname, "../..");
const { values } = parseArgs({
  options: {
    name: { type: "string" },
    cid: { type: "string" },
    rpc: { type: "string" },
    broadcast: { type: "boolean", default: false },
  },
});
const release = JSON.parse(
  await readFile(resolve(repository, "releases/site/release.json"), "utf8"),
);
const name = values.name ?? release.ens;
const cid = values.cid ?? release.cid;
const rpc = values.rpc ?? process.env.SEAL_ENS_RPC_URL;
if (!name || !/^([a-z0-9-]+\.)+eth$/.test(name))
  throw new Error(
    "Name an ENS name with --name, or record it as `ens` in releases/site/release.json.",
  );
if (!cid)
  throw new Error(
    "No published release: pass --cid, or record `cid` in releases/site/release.json.",
  );
if (!rpc) throw new Error("Pass --rpc or set SEAL_ENS_RPC_URL.");
const contenthash = ipfsContenthash(cid);

const provider = new JsonRpcProvider(rpc);
const chainId = (await provider.getNetwork()).chainId.toString();
if (!CHAINS[chainId])
  throw new Error(
    `ENS names live on mainnet or Sepolia, not chain ${chainId}.`,
  );
const node = namehash(name);
const registry = new Contract(
  REGISTRY,
  [
    "function owner(bytes32 node) view returns (address)",
    "function resolver(bytes32 node) view returns (address)",
  ],
  provider,
);
const [registered, resolverAddress] = await Promise.all([
  registry.owner(node) as Promise<string>,
  registry.resolver(node) as Promise<string>,
]);
if (registered === ZeroAddress)
  throw new Error(`${name} is not registered on ${CHAINS[chainId]}.`);
if (resolverAddress === ZeroAddress)
  throw new Error(
    `${name} has no resolver. Set one in the ENS app, then run this again.`,
  );
// A wrapped name is owned by the NameWrapper in the registry; its owner is the token holder.
let owner = registered;
if ((await provider.getCode(registered)) !== "0x") {
  try {
    owner = await new Contract(
      registered,
      ["function ownerOf(uint256 id) view returns (address)"],
      provider,
    ).ownerOf(BigInt(node));
  } catch {
    /* A contract owner that is not the NameWrapper, such as a Safe. */
  }
}
const resolver = new Contract(
  resolverAddress,
  [
    "function contenthash(bytes32 node) view returns (bytes)",
    "function setContenthash(bytes32 node, bytes hash)",
  ],
  provider,
);
const current: string = await resolver.contenthash(node).catch(() => "0x");
const currentCid = contenthashCid(current);

console.log(`Name:        ${name} on ${CHAINS[chainId]}`);
console.log(`Owner:       ${getAddress(owner)}`);
console.log(`Resolver:    ${getAddress(resolverAddress)}`);
console.log(
  `Now:         ${currentCid ?? (current === "0x" ? "no contenthash" : current)}`,
);
console.log(`Release:     ${cid}`);
console.log(`Contenthash: ${contenthash}`);
if (current.toLowerCase() === contenthash) {
  console.log("The name already points at this release. Nothing to send.");
  process.exit(0);
}
const call = {
  to: getAddress(resolverAddress),
  data: resolver.interface.encodeFunctionData("setContenthash", [
    node,
    contenthash,
  ]),
};
console.log(`Transaction: to ${call.to}, data ${call.data}`);

const key = process.env.SEAL_ENS_OWNER_KEY;
if (!values.broadcast) {
  if (key) {
    const from = new Wallet(key).address;
    await provider.call({ ...call, from }).then(
      () => console.log(`${from} may set this record.`),
      () => console.log(`${from} may not set this record on this resolver.`),
    );
  }
  console.log(
    "Dry run: nothing was signed or sent. Pass --broadcast, with SEAL_ENS_OWNER_KEY set, to send it.",
  );
  process.exit(0);
}
if (!key)
  throw new Error(
    "Set SEAL_ENS_OWNER_KEY to the private key of the name's owner.",
  );
const signer = new Wallet(key, provider);
try {
  await provider.call({ ...call, from: signer.address });
} catch {
  throw new Error(
    `${signer.address} may not set ${name}'s contenthash. Use the owner's key, or approve this account on the resolver.`,
  );
}
const sent = await signer.sendTransaction(call);
console.log(`Sent ${sent.hash}. Waiting for it to be mined…`);
const receipt = await sent.wait();
if (receipt?.status !== 1) throw new Error(`${sent.hash} reverted.`);
console.log(
  `${name} now points at ${cid}: https://${name}.limo (block ${receipt.blockNumber}).`,
);

import { Contract } from "ethers";
import * as utils from "ethers";
import type * as providers from "ethers";
import {
  PERMIT_FIELDS,
  permitDomain,
  type PermitMetadata,
} from "@seal-pool/sdk";

export const PERMIT_DETECTION = [
  "function DOMAIN_SEPARATOR() view returns(bytes32)",
  "function nonces(address) view returns(uint256)",
  "function name() view returns(string)",
  "function version() view returns(string)",
  "function PERMIT_TYPEHASH() view returns(bytes32)",
  "function eip712Domain() view returns(bytes1 fields,string name,string version,uint256 chainId,address verifyingContract,bytes32 salt,uint256[] extensions)",
];
/** EIP-2612 `Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)`. */
const EIP2612_TYPEHASH = utils.id(
  `Permit(${PERMIT_FIELDS.map((f) => `${f.type} ${f.name}`).join(",")})`,
);
/** Verified EIP-2612 domain, or undefined. Candidates are accepted only when they hash to
 * the token's on-chain DOMAIN_SEPARATOR; tokens with another permit type (for example DAI's
 * `allowed` permit) or a salted domain fall back to an allowance. */
export async function detectPermit(
  provider: providers.Provider,
  chainId: number,
  token: string,
  owner: string,
  configured?: PermitMetadata,
): Promise<PermitMetadata | undefined> {
  const asset = new Contract(token, PERMIT_DETECTION, provider);
  const optional = async <T>(read: () => Promise<T>) => {
    try {
      return await read();
    } catch {
      return undefined;
    }
  };
  // Every read at once, in one round trip; they are judged in the same order as ever.
  const required = Promise.all([asset.DOMAIN_SEPARATOR(), asset.nonces(owner)]);
  required.catch(() => {});
  const reads = Promise.all([
    optional<string>(() => asset.PERMIT_TYPEHASH()),
    optional(() => asset.eip712Domain()),
    optional<string>(() => asset.name()),
    optional<string>(() => asset.version()),
  ]);
  let separator: string;
  try {
    [separator] = await required;
  } catch {
    return undefined;
  }
  const [typehash, domain, name, version] = await reads;
  if (typehash !== undefined && typehash.toLowerCase() !== EIP2612_TYPEHASH)
    return undefined;
  const candidates: PermitMetadata[] = [
    ...(configured ? [configured] : []),
    ...(domain
      ? [{ name: String(domain[1]), version: String(domain[2]) }]
      : []),
    ...(name !== undefined
      ? (version !== undefined ? [version] : ["1", "2"]).map((v) => ({
          name,
          version: v,
        }))
      : []),
  ];
  return candidates.find(
    (candidate) =>
      utils.TypedDataEncoder.hashDomain(
        permitDomain(chainId, token, candidate),
      ).toLowerCase() === String(separator).toLowerCase(),
  );
}

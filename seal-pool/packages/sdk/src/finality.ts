export interface BlockHeader {
  number: number;
  hash: string | null;
  timestamp: number;
}
export type InclusionFinality = "included" | "safe" | "finalized";
export interface FinalityHeads {
  safe?: BlockHeader;
  finalized?: BlockHeader;
}
export interface FinalityRpc {
  getBlock(tag: number | "safe" | "finalized"): Promise<BlockHeader | null>;
}
/** Use canonical RPC tags, never a fixed confirmation count or sequencer preconfirmation. */
export async function readFinalityHeads(
  rpc: FinalityRpc,
  maximumBlock = Number.MAX_SAFE_INTEGER,
): Promise<FinalityHeads> {
  const read = async (tag: "safe" | "finalized") => {
    const block = await rpc.getBlock(tag);
    if (
      !block?.hash ||
      !Number.isSafeInteger(block.number) ||
      block.number < 0 ||
      block.number > maximumBlock ||
      !/^0x[\da-f]{64}$/i.test(block.hash)
    )
      return undefined;
    return (await rpc.getBlock(block.number))?.hash === block.hash
      ? block
      : undefined;
  };
  const [safe, finalized] = await Promise.allSettled([
    read("safe"),
    read("finalized"),
  ]);
  const heads = {
    safe: safe.status === "fulfilled" ? safe.value : undefined,
    finalized: finalized.status === "fulfilled" ? finalized.value : undefined,
  };
  if (
    heads.safe &&
    heads.finalized &&
    heads.finalized.number > heads.safe.number
  )
    return {};
  return heads;
}
/** Caller must first match the receipt's block hash against canonical history. */
export function inclusionFinality(
  blockNumber: number,
  heads: FinalityHeads,
): InclusionFinality {
  if (heads.finalized && blockNumber <= heads.finalized.number)
    return "finalized";
  if (heads.safe && blockNumber <= heads.safe.number) return "safe";
  return "included";
}

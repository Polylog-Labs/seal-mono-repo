import type { AccountVault } from "./types";

export function validateAccountOrigin(
  vault: Pick<AccountVault, "createdAt" | "creationBlock">,
  context?: string,
) {
  if (
    vault.createdAt !== undefined &&
    (!Number.isSafeInteger(vault.createdAt) || vault.createdAt <= 0)
  )
    throw new Error("Invalid account creation time");
  const anchor = vault.creationBlock;
  if (!anchor) return;
  if (
    !Number.isSafeInteger(anchor.chainId) ||
    anchor.chainId <= 0 ||
    !anchor.deploymentId ||
    !Number.isSafeInteger(anchor.number) ||
    anchor.number < 0 ||
    !/^0x[\da-f]{64}$/i.test(anchor.hash) ||
    (context &&
      !context.startsWith(
        `seal:account:v1:${anchor.chainId}:${anchor.deploymentId}:`,
      ))
  )
    throw new Error("Invalid account creation block");
}
/** A document keeps the first deployment. Compare heights only within that deployment. */
export function earlierCreationBlock(
  left: AccountVault["creationBlock"],
  right: AccountVault["creationBlock"],
) {
  if (!left || !right) return left ?? right;
  if (
    left.chainId !== right.chainId ||
    left.deploymentId !== right.deploymentId
  )
    return left;
  return left.number < right.number ||
    (left.number === right.number && left.hash < right.hash)
    ? left
    : right;
}

/** A device vault only accepts records for its own deployment. */
export function mergeAccountOrigin(a: AccountVault, b: AccountVault) {
  validateAccountOrigin(a);
  validateAccountOrigin(b);
  const left = a.creationBlock,
    right = b.creationBlock;
  if (
    left &&
    right &&
    (left.chainId !== right.chainId || left.deploymentId !== right.deploymentId)
  )
    throw new Error("Cannot merge creation blocks from different deployments");
  return {
    createdAt:
      a.createdAt && b.createdAt
        ? Math.min(a.createdAt, b.createdAt)
        : a.createdAt || b.createdAt,
    creationBlock: earlierCreationBlock(left, right),
  };
}

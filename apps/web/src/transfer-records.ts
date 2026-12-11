import { en } from "../../shared/i18n/core";
import type { AccountVault, Config, TransferFile } from "./types";
import { formatUtcDateTime } from "./date-time";

export interface Settlement {
  kind: "claimed" | "reclaimed";
  txHash: string;
  block: number;
  blockHash: string;
  timestamp: number;
}
export interface TransferRecord {
  chainId: number;
  pool: string;
  scope: string;
  commitment: string;
  nullifier: string;
  recipientPayloadHash: string;
  refundPayloadHash: string;
  transferTxHash: string;
  role: "recipient" | "refund";
  observedBlock: number;
  observedBlockHash: string;
  /** A canonical rescan no longer contains the creation event (for example after a reorg). */
  missing?: boolean;
  settlement?: Settlement;
}
export function validateTransferRecords(
  records: AccountVault["transferRecords"],
) {
  if (records === undefined) return;
  if (!records || typeof records !== "object" || Array.isArray(records))
    throw new Error("Invalid saved transfer records");
  const hash = (value: unknown) =>
    typeof value === "string" && /^0x[\da-f]{64}$/i.test(value);
  const integer = (value: unknown) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const field = (value: unknown) =>
    typeof value === "string" &&
    /^(0|[1-9]\d{0,77})$/.test(value) &&
    BigInt(value) < 1n << 256n;
  for (const [key, record] of Object.entries(records)) {
    if (
      !record ||
      !integer(record.chainId) ||
      record.chainId === 0 ||
      !/^0x[\da-f]{40}$/i.test(record.pool) ||
      ![
        record.scope,
        record.commitment,
        record.nullifier,
        record.recipientPayloadHash,
        record.refundPayloadHash,
      ].every(field) ||
      !hash(record.transferTxHash) ||
      !["recipient", "refund"].includes(record.role) ||
      !integer(record.observedBlock) ||
      !hash(record.observedBlockHash) ||
      (record.missing !== undefined && typeof record.missing !== "boolean") ||
      transferKey(record) !== key
    )
      throw new Error("Invalid saved transfer identity or observation");
    const settlement = record.settlement;
    if (
      settlement &&
      (record.missing ||
        !["claimed", "reclaimed"].includes(settlement.kind) ||
        !hash(settlement.txHash) ||
        !hash(settlement.blockHash) ||
        !integer(settlement.block) ||
        settlement.block > record.observedBlock ||
        !integer(settlement.timestamp) ||
        settlement.timestamp === 0)
    )
      throw new Error("Invalid saved transfer settlement");
  }
}
export function transferKey(
  file: Pick<TransferFile, "chainId" | "pool" | "scope" | "commitment">,
) {
  return `${file.chainId}:${file.pool.toLowerCase()}:${BigInt(file.scope)}:${BigInt(file.commitment)}`;
}
export function savedTransfer(
  file: TransferFile,
  config: Config,
  vault: AccountVault,
) {
  if (
    file.chainId !== config.chainId ||
    file.pool.toLowerCase() !== config.pool.toLowerCase()
  )
    return;
  const record = vault.transferRecords?.[transferKey(file)];
  if (
    !record ||
    record.missing ||
    transferKey(record) !== transferKey(file) ||
    record.transferTxHash.toLowerCase() !== file.txHash.toLowerCase() ||
    BigInt(record.recipientPayloadHash) !== BigInt(file.recipientPayloadHash) ||
    BigInt(record.refundPayloadHash) !== BigInt(file.refundPayloadHash)
  )
    return;
  return record;
}
export function settlementMessage(
  record: Pick<TransferRecord, "role" | "settlement">,
) {
  const settled = record.settlement;
  if (!settled) return en("Already in your account — checking current status.");
  const date = formatUtcDateTime(settled.timestamp);
  if (settled.kind === "reclaimed")
    return record.role === "refund"
      ? en`You already reclaimed this transfer on ${date}.`
      : en`The sender reclaimed this transfer on ${date}. Ask them to send it again.`;
  return record.role === "recipient"
    ? en`You already deposited this into your balance on ${date}.`
    : en`The recipient claimed this transfer on ${date}.`;
}
/** A pre-confirmation scan or old display cache cannot revive a locally confirmed claim. */
export function applySavedSettlements<
  T extends {
    commitment: bigint;
    spent: boolean;
    settledAs?: "claimed" | "reclaimed";
  },
>(
  payments: T[],
  records: AccountVault["transferRecords"],
  config: Config,
  block: number,
) {
  const settled = new Map(
    Object.values(records || {})
      .filter(
        (record) =>
          record.chainId === config.chainId &&
          record.pool.toLowerCase() === config.pool.toLowerCase() &&
          record.observedBlock >= block &&
          record.settlement,
      )
      .map((record) => [record.commitment, record.settlement!]),
  );
  return payments.map((payment) => {
    const settlement = settled.get(payment.commitment.toString());
    return settlement
      ? { ...payment, spent: true, settledAs: settlement.kind }
      : payment;
  });
}
/** Latest chain observation wins; equal-height forks still require reconciliation. */
export function mergeTransferRecords(
  a: AccountVault["transferRecords"],
  b: AccountVault["transferRecords"],
) {
  validateTransferRecords(a);
  validateTransferRecords(b);
  if (!a && !b) return undefined;
  const result: NonNullable<AccountVault["transferRecords"]> = {};
  for (const [key, record] of [
    ...Object.entries(a || {}),
    ...Object.entries(b || {}),
  ]) {
    if (transferKey(record) !== key)
      throw new Error("Invalid transfer record identity");
    const previous = result[key];
    if (
      !previous ||
      record.observedBlock > previous.observedBlock ||
      (record.observedBlock === previous.observedBlock &&
        JSON.stringify(record) > JSON.stringify(previous))
    )
      result[key] = record;
  }
  return result;
}

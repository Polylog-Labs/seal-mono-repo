/**
 * A hash-based pool state holding one record of every kind, for the account document's tests and
 * the seal-cli interop fixture (scripts/tests/fixtures/generate-account-interop-fixture.ts).
 */
import {
  emptyPositionWalletState,
  type InFlightRecord,
  type PositionWalletState,
} from "@seal-pool/sdk/stark";

export const CHAIN_ID = 11155111n;
export const POOL = "0x00000000000000000000000000000000000000a1";

/** A 32-byte digest whose bytes are all `byte`. */
export const h32 = (byte: number) =>
  "0x" + byte.toString(16).padStart(2, "0").repeat(32);
const elements = (n: number, from: number) =>
  Array.from({ length: n }, (_, i) => from + i);

/** An intent's proof: `bytes` long (a real one is about 75 KB). */
export const proofOf = (bytes: number) => "0x" + "ab".repeat(bytes);

export function inFlightRecord(
  id: number,
  state: InFlightRecord["state"],
  proofBytes = 64,
): InFlightRecord {
  return {
    id: h32(id),
    operation: "transfer",
    state,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000 + id,
    deadline: 1_800_000_000n,
    nullifiers: [h32(id + 1), h32(id + 2)],
    commitments: [h32(id + 3), h32(id + 4), h32(id + 5)],
    notes: [h32(id + 6)],
    via: "relayer",
    relayer: "https://relayer.example",
    ...(state === "proved" ? {} : { transactionHash: h32(id + 7) }),
    request: {
      operation: "transfer",
      memo: "0x0102",
      proof: {
        method: "transact",
        proof: proofOf(proofBytes),
        pv: elements(4, 1).map(String),
        nf: [h32(id + 1), h32(id + 2)],
        cm: [h32(id + 3), h32(id + 4), h32(id + 5)],
        publicOut: "0",
        recipient: "0x0000000000000000000000000000000000000000",
        fee: "0",
        actionHash: h32(id + 8),
      } as never,
    },
  };
}

export function sampleState({
  proofBytes = 64,
}: { proofBytes?: number } = {}): PositionWalletState {
  const state = emptyPositionWalletState(CHAIN_ID, POOL);
  state.notes = [
    {
      position: h32(0x10),
      shares: "1000000",
      cm: h32(0x11),
      blind: elements(7, 1),
      source: "direct",
    },
    {
      position: h32(0x10),
      shares: "250",
      cm: h32(0x12),
      pending: {
        recipientPk: h32(0x13),
        refundPk: h32(0x14),
        rho: elements(7, 9),
      },
      source: "received",
    },
    {
      position: h32(0x10),
      shares: "75",
      cm: h32(0x15),
      blind: elements(7, 20),
      sk: elements(8, 30),
      source: "link",
    },
  ];
  state.requests = [
    { nonce: "0x" + "07".repeat(16), pre: h32(0x20), purpose: "direct" },
    {
      nonce: "0x" + "08".repeat(16),
      pre: h32(0x21),
      purpose: "rfq",
      position: h32(0x10),
      until: 1_800_000_000,
    },
  ];
  state.sent = [
    {
      kind: "pending",
      position: h32(0x10),
      shares: "40",
      cm: h32(0x30),
      pending: {
        recipientPk: h32(0x31),
        refundPk: h32(0x32),
        rho: elements(7, 40),
      },
      memo: "0x0a0b0c",
      tx: h32(0x33),
    },
    {
      kind: "link",
      position: h32(0x10),
      shares: "5",
      cm: h32(0x34),
      linkSk: elements(8, 50),
    },
  ];
  state.intents = [
    {
      id: h32(0x40),
      adapter: "0x00000000000000000000000000000000000000b2",
      intent: {
        terms: {
          sellPosition: h32(0x10),
          sellShares: 100n,
          buyPosition: h32(0x41),
          startAmount: 120n,
          endAmount: 110n,
          auctionStart: 1_700_000_000n,
          auctionEnd: 1_700_000_600n,
          expiresAt: 1_700_003_600n,
          receivePrecommitment: h32(0x42),
          nonce: h32(0x43),
        },
        proof: proofOf(proofBytes),
        pv: Array.from({ length: 76 }, (_, i) => BigInt(i)),
        memoHash: h32(0x44),
        hint: h32(0x45),
      },
      nullifiers: [h32(0x46)],
      receivePre: h32(0x42),
      expiresAt: 1_700_003_600,
    },
  ];
  state.legs = [
    {
      tradeHash: h32(0x50),
      deadline: 1_700_000_900,
      nullifiers: [h32(0x51)],
      receives: h32(0x52),
    },
  ];
  state.inFlight = [
    inFlightRecord(0x60, "broadcast", proofBytes),
    inFlightRecord(0x70, "mined", proofBytes),
  ];
  state.announced = [
    {
      cm: h32(0x80),
      position: h32(0x10),
      shares: "9",
      precommitment: h32(0x81),
      memoHash: h32(0x82),
    },
  ];
  state.memosScanned = 42;
  return state;
}

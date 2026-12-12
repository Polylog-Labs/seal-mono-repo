// The prover's helpers as the SDK calls them, against seal-core's SDK vectors
// (crates/seal-core/testdata/sdk-vectors.json), and the TypeScript key derivations that must agree
// with them: the deposit hint and the account of the words.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { REPOSITORY, loadNodeProver } from "./testProver.js";
import {
  depositHint,
  openDepositHint,
  wordKeys,
  normalizeWords,
} from "./memo.js";
import type { NoteSecretKind } from "./types.js";

const S = JSON.parse(
  readFileSync(
    `${REPOSITORY}crates/seal-core/testdata/sdk-vectors.json`,
    "utf8",
  ),
);
const h = await loadNodeProver();

describe("sdk-vectors.json through the helpers", () => {
  it("accounts", () => {
    for (const v of S.accounts) {
      expect(h.accountPk(v.words)).toBe(v.pk);
      expect(
        h.depositNote(
          v.words,
          31337n,
          "0x5fbdb2315678afecb367f032d93f642f64180aa3",
        ).sk,
      ).toEqual(v.sk);
    }
  });
  it("note secrets", () => {
    for (const v of S.noteSecret)
      expect(
        h.noteSecret(
          v.words,
          BigInt(v.chainId),
          v.pool,
          v.kind as NoteSecretKind,
          v.nonce,
          v.index,
        ),
      ).toEqual(v.secret);
  });
  it("request precommitments", () => {
    for (const v of S.requestPre)
      expect(h.requestPre(v.words, BigInt(v.chainId), v.pool, v.nonce)).toBe(
        v.pre,
      );
  });
  it("precommitments and pending precommitments", () => {
    for (const v of S.precommitment)
      expect(h.precommitment(v.pk, v.blind)).toBe(v.pre);
    for (const v of S.pendPre)
      expect(h.pendPre(v.recipientPk, v.refundPk, v.rho)).toBe(v.pendPre);
  });
  it("note commitments", () => {
    for (const v of S.noteCommitment)
      expect(h.noteCommitment(v.position, v.shares, v.pre)).toBe(v.cm);
  });
  it("nullifiers", () => {
    for (const v of S.nullifier)
      expect(h.nullifier(v.sk, v.cm, v.index, v.scope)).toBe(v.nf);
    for (const v of S.pendingNullifier)
      expect(h.pendingNullifier(v.pendPre, v.cm, v.index, v.scope)).toBe(v.nf);
  });
  it("scopes", () => {
    for (const v of S.scope)
      expect(h.scope(BigInt(v.chainId), v.pool)).toEqual(v.scope);
  });
});

describe("TypeScript derivations agree with the prover", () => {
  const words = S.accounts[1].words as string;
  const pool = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
  it("normalizes words as the prover reads them", () => {
    expect(
      normalizeWords(`  ${words.toUpperCase().replaceAll(" ", ",\n")} `),
    ).toBe(words);
    expect(h.accountPk(normalizeWords(words.toUpperCase()))).toBe(
      S.accounts[1].pk,
    );
  });
  it("the deposit hint of the words is the prover's", () => {
    const note = h.depositNote(words, 31337n, pool);
    expect(note.depositHint).toMatch(/^0x01[\da-f]{62}$/);
    const nonce = Uint8Array.from(
      Buffer.from(note.depositHint!.slice(4, 36), "hex"),
    );
    const keys = wordKeys(words);
    expect(depositHint(keys.recoveryKey, 31337n, pool, nonce)).toBe(
      note.depositHint,
    );
    const opened = openDepositHint(
      keys.recoveryKey,
      31337n,
      pool,
      note.depositHint!,
    );
    expect(opened && Buffer.from(opened).toString("hex")).toBe(
      note.depositHint!.slice(4, 36),
    );
    // The deposit's precommitment is `deposit.rho` of that nonce.
    const blind = h.noteSecret(
      words,
      31337n,
      pool,
      "deposit.rho",
      `0x${note.depositHint!.slice(4, 36)}`,
      0,
    );
    expect(h.precommitment(h.accountPk(words), blind)).toBe(note.pre);
  });
});

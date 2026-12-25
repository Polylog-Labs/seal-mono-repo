/**
 * A deposit address is the same on every chain its factory is at (SPEC §4.12): ETH sent to an
 * address issued on Ethereum, but on Base, is swept into Base's pool with Ethereum's hint and
 * `deposit.rho`. The account's wallet on Base finds it once it reads deposits with Ethereum's
 * domain too (`depositDomains`).
 */
import { ZeroAddress, getAddress, toBeHex } from "ethers";
import { describe, expect, it } from "vitest";
import { NoteDiscovery, type DepositDomain } from "./discovery.js";
import type { PoolView } from "./history.js";
import { depositHint, wordKeys } from "./memo.js";
import { positionHex, positionId } from "./position.js";
import { loadNodeProver } from "./testProver.js";
import type { RebuildLogs } from "./types.js";

const helpers = await loadNodeProver();
const words =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";
/** One pool address on both chains, as a deployer at the same nonce gives. */
const POOL = getAddress(toBeHex(0x5ea1, 20));
const ethereum: DepositDomain = { chainId: 1n, pool: POOL };
const base: DepositDomain = { chainId: 8453n, pool: POOL };
const eth = positionHex(positionId(ZeroAddress, "idle"));
const shares = "999000000000000000";

/** The deposit of a sweep on `arrival` for the address `issuing` derived with `nonce`. */
function sweptDeposit(issuing: DepositDomain, nonce: Uint8Array, index = 0) {
  const blind = helpers.noteSecret(
    words,
    issuing.chainId,
    issuing.pool,
    "deposit.rho",
    toBeHex(BigInt(`0x${Buffer.from(nonce).toString("hex")}`), 16),
    0,
  );
  const pre = helpers.precommitment(helpers.accountPk(words), blind);
  return {
    event: "Deposit" as const,
    tx: toBeHex(0x7e + index, 32),
    position: eth,
    cm: helpers.noteCommitment(eth, shares, pre),
    index,
    shares,
    hint: depositHint(
      wordKeys(words).recoveryKey,
      issuing.chainId,
      issuing.pool,
      nonce,
    ),
  };
}
const logsView = (logs: RebuildLogs["logs"]) =>
  ({
    rebuildLogs: () => ({ positions: [eth], logs }),
  }) as unknown as PoolView;
const wallet = (domain: DepositDomain, depositDomains?: DepositDomain[]) =>
  new NoteDiscovery({
    helpers,
    words,
    chainId: domain.chainId,
    pool: domain.pool,
    depositDomains,
    nullifierOf: (file, cm, index) =>
      helpers.nullifier(
        file.sk,
        cm,
        index,
        helpers.scope(domain.chainId, domain.pool),
      ),
  });

describe("deposits swept on another chain", () => {
  const nonce = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
  const logs = [sweptDeposit(ethereum, nonce)];

  it("the wallet on Base finds the note of an address Ethereum issued", () => {
    // Base's own domain doesn't open Ethereum's hint.
    expect(wallet(base).found(logsView(logs))).toEqual([]);
    const [note, ...rest] = wallet(base, [ethereum]).found(logsView(logs));
    expect(rest).toEqual([]);
    expect(note.shares).toBe(BigInt(shares));
    expect(note.cm).toBe(logs[0].cm.toLowerCase());
    expect(note.position).toBe(eth);
    // The opening is the one the issuing deployment's own rebuild gives: Base spends it with the
    // account's key and Base's scope.
    const home = helpers.rebuild(
      words,
      ethereum.chainId,
      ethereum.pool,
      JSON.stringify({ positions: [eth], logs }),
    );
    expect(note.file).toEqual(home.notes[0].note);
    expect(note.nf).toBe(
      helpers.nullifier(
        note.file.sk,
        note.cm,
        0,
        helpers.scope(base.chainId, base.pool),
      ),
    );
  });

  it("leaves a copied hint whose commitment isn't the account's", () => {
    const copied = { ...sweptDeposit(ethereum, nonce, 1), cm: toBeHex(5, 32) };
    expect(wallet(base, [ethereum]).found(logsView([copied]))).toEqual([]);
  });

  it("reads each deposit once, with this deployment's domain first", () => {
    const own = sweptDeposit(base, nonce, 1);
    const found = wallet(base, [ethereum, base]).found(
      logsView([...logs, own]),
    );
    expect(found.map((note) => note.index)).toEqual([0, 1]);
  });
});

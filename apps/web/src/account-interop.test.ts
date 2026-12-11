import { describe, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { deriveRootKeys } from "./account-root";
import { importVaultKey, sealAccountFile } from "./account-file";
import { encodeAccountDocument } from "./account-document";
import { readAccountFile } from "./private-account";
import {
  CHAIN_ID,
  POOL,
  h32,
  sampleState,
} from "../test-support/pool-state";

/**
 * The account file is one format for the web app and seal-cli (docs/protocol/ACCOUNT_STATE.md).
 * seal-cli/tests/fixtures holds a file each wrote with the words below; each reads the other's
 * (seal-cli's side: store.rs's tests). `WRITE_ACCOUNT_FIXTURES=1` writes the web app's again.
 */
const phrase = `${"abandon ".repeat(23)}art`;
const fixture = (name: string) =>
  new URL(`../../../seal-cli/tests/fixtures/${name}`, import.meta.url);
const vaultKey = async () =>
  importVaultKey((await deriveRootKeys(phrase)).vaultKey);

describe("the account file seal-cli and the web app share", () => {
  it("the web app's opens as it was written", async () => {
    const document = {
      stack: "hash-based" as const,
      exportedAt: 1_700_000_000_000,
      name: "Savings",
      pools: [
        {
          chainId: String(CHAIN_ID),
          pool: POOL,
          deployment: "seal:account:v1:11155111:sepolia:0x0000000000000000000000000000000000000001",
          state: sampleState(),
          app: { contacts: [] },
        },
      ],
    };
    if (process.env.WRITE_ACCOUNT_FIXTURES)
      writeFileSync(
        fixture("account-file-web.json"),
        await sealAccountFile(
          await vaultKey(),
          encodeAccountDocument(document),
        ),
      );
    const text = readFileSync(fixture("account-file-web.json"), "utf8");
    const read = await readAccountFile(text, await vaultKey());
    expect(JSON.stringify(encodeAccountDocument(read.document))).toBe(
      JSON.stringify(encodeAccountDocument(document)),
    );
  });

  it("seal-cli's opens with the same words and holds its pool's records", async () => {
    const text = readFileSync(fixture("account-file-cli.json"), "utf8");
    const { document } = await readAccountFile(text, await vaultKey());
    expect(document.pools).toHaveLength(1);
    const [entry] = document.pools;
    expect(entry).toMatchObject({ chainId: String(CHAIN_ID), pool: POOL });
    expect(entry.app).toBeUndefined();
    const state = entry.state;
    // What seal-cli read from the web app's file, written back by its own code.
    const web = sampleState();
    expect(state.notes).toEqual(web.notes);
    expect(state.requests).toEqual(web.requests);
    expect(state.sent).toEqual(web.sent);
    expect(state.intents).toEqual(web.intents);
    expect(state.legs).toEqual(web.legs);
    expect(state.inFlight.map((r) => [r.id, r.state])).toEqual([
      [h32(0x60), "broadcast"],
      [h32(0x70), "mined"],
    ]);
    expect(state.announced).toEqual(web.announced);
    expect(state.memosScanned).toBe(42);
  });
});

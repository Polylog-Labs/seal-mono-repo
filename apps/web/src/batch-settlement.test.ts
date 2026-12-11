import { describe, expect, it } from "vitest";
import type { InFlightRecord } from "@seal-pool/sdk/stark";
import {
  BATCH_TIP,
  batchMinutes,
  batchQueuedResult,
  batchRouteOffered,
  batchTerm,
  batchWaitView,
  readBatchSlots,
  settlementChoice,
  skipReasonText,
  type BatchWait,
} from "./batch-settlement";
import { batchWaitRows, shownBatchRecords } from "./use-batch-waits";
import { appRecords, decryptVault, encryptVault, newVault } from "./storage";
import { vaultKeysFromPhrase } from "./account-root";
import { importVaultKey } from "./account-file";

const ID = `0x${"ab".repeat(32)}`;
const label = {
  title: "Withdrawal",
  amount: "25 USDC",
  token: "USDC",
  queuedAt: 1_700_000_000_000,
  deadline: 1_700_003_600,
};

describe("where the batch route is offered", () => {
  it("only on a deployment that has batch settlement, never in a preview", () => {
    expect(batchRouteOffered({ batchRoute: true })).toBe(true);
    expect(batchRouteOffered({})).toBe(false);
    expect(batchRouteOffered({ batchRoute: true, preview: true })).toBe(false);
  });
});

describe("the review's choice of route", () => {
  it("defaults to the action's own transaction, and offers the batch with its fee and wait", () => {
    const picked: boolean[] = [];
    const choice = settlementChoice({
      direct: { fee: "0.40 USDC", review: { terms: [] } },
      batch: {
        fee: "0.06 USDC",
        seconds: 3600,
        review: { terms: [batchTerm(3600)], amount: "9.94 USDC" },
      },
      onChange: (batched) => picked.push(batched),
    });
    expect(choice.options.map((option) => option.id)).toEqual([
      "direct",
      "batch",
    ]);
    expect(choice.options[0].label).toBe("Send now");
    expect(choice.options[0].detail).toBe(
      "0.40 USDC fee · settles in about a minute",
    );
    expect(choice.options[1].label).toBe("Batched");
    expect(choice.options[1].detail).toBe(
      "0.06 USDC fee · cheaper, settles with other actions within 60 min",
    );
    expect(choice.options[1].review?.amount).toBe("9.94 USDC");
    choice.onChange?.("batch");
    choice.onChange?.("direct");
    expect(picked).toEqual([true, false]);
  });

  it("says when a batched action settles, with why on hover", () => {
    expect(batchTerm(3600)).toEqual({
      label: "Settles",
      value: "Within 60 min, in a batch",
      title: BATCH_TIP,
    });
    expect(batchMinutes(1800)).toBe(30);
    expect(batchMinutes(61)).toBe(2);
    expect(batchMinutes(0)).toBe(1);
  });

  it("never calls a queued action complete on its receipt", () => {
    const [title, label, text] = batchQueuedResult("3:12 PM");
    expect(title).toBe("Waiting in a batch");
    expect(label).toBe("Queued");
    expect(text).toContain("by 3:12 PM");
    expect(`${title} ${label} ${text}`).not.toMatch(/complete/i);
  });
});

describe("a batched action's wait", () => {
  const view = (wait: BatchWait, reason?: string) =>
    batchWaitView(wait, { reason, until: "3:12 PM" });

  it("offers Send now while it waits for a batch, not once its batch is under way", () => {
    for (const wait of ["waiting", "queued", "checking"] as const) {
      expect(view(wait).sendNow).toBe(true);
      expect(view(wait).dismiss).toBe(false);
      expect(view(wait).tone).toBe("pending");
    }
    expect(view("queued").text.join(" ")).toContain("by 3:12 PM");
    for (const wait of ["aggregating", "settling"] as const) {
      expect(view(wait).sendNow).toBe(false);
      expect(view(wait).tone).toBe("pending");
    }
    expect(view("settled")).toMatchObject({
      label: "Settled",
      tone: "done",
      sendNow: false,
    });
  });

  it("says every unsettled ending charged nothing, and can be sent now or cleared", () => {
    for (const wait of ["skipped", "released", "expired"] as const) {
      const shown = view(wait);
      expect(shown.label).toBe("Not settled");
      expect(shown.tone).toBe("ended");
      expect(shown.text).toContain(
        "Nothing was charged, and its funds are free again.",
      );
      expect(shown.sendNow).toBe(true);
      expect(shown.dismiss).toBe(true);
    }
    // Unknown to the relayer: it may still settle, so it isn't cleared.
    expect(view("unknown")).toMatchObject({ sendNow: true, dismiss: false });
  });

  it("says why the pool skipped it", () => {
    expect(view("skipped", "nullifier spent").text[0]).toBe(
      "One of its notes was spent by another action first.",
    );
    expect(skipReasonText("UnknownRoot")).toBe(
      "Its proof was made for a pool state that had changed.",
    );
    expect(skipReasonText("expired")).toBe(
      "Its time ran out before its batch settled.",
    );
    expect(skipReasonText(undefined)).toBe(
      "The pool couldn’t settle it in its batch.",
    );
  });
});

describe("the batched actions listed", () => {
  const record = (change: Partial<InFlightRecord> = {}): InFlightRecord =>
    ({
      id: ID,
      operation: "withdraw",
      state: "submitted",
      createdAt: 1,
      updatedAt: 1,
      deadline: 1_700_003_600n,
      nullifiers: [],
      commitments: [],
      notes: [],
      via: "relayer",
      route: "batch",
      quoteId: "q1",
      ...change,
    }) as InFlightRecord;
  const until = (deadline: number) => `at ${deadline}`;

  it("lists every open one, and one that ended only while this device keeps its label", () => {
    expect(shownBatchRecords([record()], {})).toHaveLength(1);
    expect(shownBatchRecords([record({ route: undefined })], {})).toHaveLength(
      0,
    );
    expect(shownBatchRecords([record({ released: true })], {})).toHaveLength(0);
    expect(
      shownBatchRecords([record({ released: true })], { [ID]: label as never }),
    ).toHaveLength(1);
    expect(
      shownBatchRecords([record({ state: "replaced" })], {
        [ID]: label as never,
      }),
    ).toHaveLength(0);
    // Sent now: its wait is over.
    expect(
      shownBatchRecords([record()], {
        [ID]: { ...label, sentNow: true } as never,
      }),
    ).toHaveLength(0);
  });

  it("reads its wait from the relayer's status, else from its record", () => {
    const [waiting] = batchWaitRows([record()], {}, {}, until);
    expect(waiting.wait).toBe("waiting");
    expect(waiting.view.sendNow).toBe(true);
    expect(waiting.view.text[0]).toContain("by at 1700003600");
    const [queued] = batchWaitRows(
      [record()],
      {},
      { [ID]: { wait: "aggregating" } },
      until,
    );
    expect(queued.wait).toBe("aggregating");
    expect(
      batchWaitRows([record({ state: "mined" })], {}, {}, until)[0].wait,
    ).toBe("settled");
    expect(
      batchWaitRows([record({ released: true })], {}, {}, until)[0].wait,
    ).toBe("released");
    // Past its deadline the record has ended: it can't be sent now any more.
    const [expired] = batchWaitRows(
      [record({ state: "expired" })],
      {},
      {},
      until,
    );
    expect(expired.wait).toBe("expired");
    expect(expired.view.sendNow).toBe(false);
    expect(expired.view.dismiss).toBe(true);
  });
});

describe("this device's batch labels", () => {
  it("keeps what holds together and drops the rest", () => {
    const entry = { kind: "withdraw", token: "USDC", amount: "25000000" };
    const read = readBatchSlots({
      [ID]: { ...label, entry },
      [`0x${"cd".repeat(32)}`]: { ...label, sentNow: true },
      "not-an-id": label,
      [`0x${"01".repeat(32)}`]: { ...label, deadline: "soon" },
      [`0x${"02".repeat(32)}`]: { ...label, entry: { ...entry, kind: "mint" } },
      [`0x${"03".repeat(32)}`]: { ...label, sentNow: false },
    });
    expect(Object.keys(read)).toEqual([ID, `0x${"cd".repeat(32)}`]);
    expect(read[ID].entry).toEqual(entry);
    expect(readBatchSlots("nothing")).toEqual({});
    expect(readBatchSlots([label])).toEqual({});
  });
});

describe("this device's batch labels in its vault", () => {
  it("are saved and opened again, and never exported with the account", async () => {
    const { root, keys } = await vaultKeysFromPhrase(
      `${"abandon ".repeat(23)}art`,
    );
    const key = await importVaultKey(new Uint8Array(root.vaultKey));
    const vault = newVault(keys);
    vault.batchSlots = { [ID]: { ...label, token: "USDC" } };
    const opened = await decryptVault(await encryptVault(vault, key), key);
    expect(opened.batchSlots).toEqual(vault.batchSlots);
    expect(JSON.stringify(appRecords(vault) ?? {})).not.toContain(ID);
  });
});

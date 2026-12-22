import { describe, expect, it } from "vitest";
import type { InFlightRecord } from "@seal-pool/sdk/stark";
import {
  BATCH_TIP,
  TIER_NAMES,
  TIER_ORDER,
  aboutText,
  batchMinutes,
  batchQueuedResult,
  batchRouteOffered,
  batchTerm,
  batchWaitView,
  quoteBook,
  readBatchSlots,
  releaseReasonText,
  savingPercent,
  skipReasonText,
  slotHold,
  slotWindows,
  windowShort,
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
  const sealPool = {
    batchSettlement: "0x00000000000000000000000000000000000000b5",
  } as never;
  const relayerUrl = "https://intent.sealpool.app";
  it("only where the deployment names its batch settlement and a relayer, never in a preview", () => {
    expect(batchRouteOffered({ sealPool, relayerUrl })).toBe(true);
    expect(batchRouteOffered({ sealPool })).toBe(false);
    expect(batchRouteOffered({ sealPool: {} as never, relayerUrl })).toBe(
      false,
    );
    expect(batchRouteOffered({ relayerUrl })).toBe(false);
    expect(batchRouteOffered({ sealPool, relayerUrl, preview: true })).toBe(
      false,
    );
  });
});

describe("the review's batch slots", () => {
  it("say when a batched action settles, with why on hover", () => {
    expect(batchTerm(3600)).toEqual({
      label: "Settles",
      value: "Within 1 hour, in a batch",
      title: BATCH_TIP,
    });
    expect(batchTerm(14400).value).toBe("Within 4 hours, in a batch");
    expect(batchTerm(43200).value).toBe("Within 12 hours, in a batch");
    expect(windowShort(14400)).toBe("4 h");
    expect(batchMinutes(1800)).toBe(30);
    expect(batchMinutes(61)).toBe(2);
    expect(batchMinutes(0)).toBe(1);
    expect(aboutText(1500)).toBe("25 min");
    expect(aboutText(20)).toBe("1 min");
    expect(aboutText(7200)).toBe("2 h");
  });

  it("wait an hour at most over the pool's current root", () => {
    expect(slotWindows([3600, 14400, 43200], false)).toEqual([
      3600, 14400, 43200,
    ]);
    expect(slotWindows([3600, 14400, 43200], true)).toEqual([3600]);
    expect(slotWindows([14400, 43200], true)).toEqual([]);
  });

  it("name the tiers, the default first and the cheapest next", () => {
    expect(TIER_ORDER).toEqual([8, 16, 4]);
    expect(TIER_NAMES[8].label).toBe("Standard");
    expect(TIER_NAMES[16].label).toBe("Saver");
    expect(TIER_NAMES[16].detail).toMatch(/^Cheapest/);
    expect(TIER_NAMES[4].label).toBe("Group");
  });

  it("save a whole percent of the direct fee, or nothing", () => {
    expect(savingPercent(400_000n, 60_000n)).toBe(85);
    expect(savingPercent(400_000n, 400_000n)).toBe(0);
    expect(savingPercent(400_000n, 500_000n)).toBe(-25);
    expect(savingPercent(0n, 1n)).toBe(0);
  });

  it("are quoted once per tier and wait, and again only after a quote fails", async () => {
    let calls = 0;
    const quote = quoteBook(async (tier, window) => {
      calls++;
      if (tier === 4 && calls === 4) throw new Error("busy");
      return {
        tier,
        window,
        fee: `${tier}`,
        saving: 50,
        deadline: 1,
        review: {},
      };
    });
    await quote(8, 3600);
    await quote(8, 3600);
    await quote(16, 3600);
    await quote(8, 14400);
    expect(calls).toBe(3);
    await expect(quote(4, 3600)).rejects.toThrow("busy");
    await expect(quote(4, 3600)).resolves.toMatchObject({ tier: 4 });
    expect(calls).toBe(5);
  });

  it("never call a queued action complete on its receipt", () => {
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

  it("keeps the funds of one the relayer dropped held until its deadline, as it could still settle", () => {
    // The pool checks a skipped row again whenever its batch is sent again, and the relayer still
    // holds a released slot's proof: until its deadline either can settle (#380).
    for (const wait of ["skipped", "released", "expired"] as const) {
      const shown = view(wait);
      expect(shown.label).toBe("Not settled yet");
      expect(shown.tone).toBe("pending");
      expect(shown.text.slice(1)).toEqual([
        "Nothing has been charged. It could still settle until 3:12 PM, so its funds stay held until then.",
        "Send it now to settle it at once, for the normal fee. It spends the same funds, so it can’t pay twice.",
      ]);
      expect(shown.sendNow).toBe(true);
      // Cleared, it would still hold its funds with nothing to say why.
      expect(shown.dismiss).toBe(false);
    }
  });

  it("says every unsettled ending charged nothing, and can be sent now or cleared", () => {
    for (const wait of ["skipped", "released", "expired"] as const) {
      for (const hold of ["released", "ended"] as const) {
        const shown = batchWaitView(wait, { until: "3:12 PM", hold });
        expect(shown.label).toBe("Not settled");
        expect(shown.tone).toBe("ended");
        expect(shown.text).toContain(
          "Nothing was charged, and its funds are free again.",
        );
        expect(shown.sendNow).toBe(true);
        expect(shown.dismiss).toBe(true);
        // Freed early by an earlier build while the relayer held its proof: valid until the
        // deadline. Ended on chain, it can't settle any more.
        expect(/could still settle/.test(shown.text.join(" "))).toBe(
          hold === "released" && wait !== "expired",
        );
      }
    }
    // Unknown to the relayer: it may still settle, so it isn't cleared.
    expect(view("unknown")).toMatchObject({ sendNow: true, dismiss: false });
  });

  it("says why the relayer released it", () => {
    expect(view("released", "root_changed").text[0]).toBe(
      "Another action changed the pool before the relayer could record the state its proof was made for.",
    );
    expect(releaseReasonText("payout_failed")).toBe(
      "Its token wouldn’t pay out to its recipient.",
    );
    expect(releaseReasonText("aggregation_failed")).toBe(
      "The relayer couldn’t add its proof to a batch.",
    );
    for (const reason of ["deadline", "not_covered", undefined])
      expect(releaseReasonText(reason)).toBe(
        "The relayer dropped it, as no batch could settle it in time.",
      );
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
    // Skipped by the pool, its record still holding its notes: it waits for its deadline.
    const [skipped] = batchWaitRows(
      [record()],
      {},
      { [ID]: { wait: "skipped", reason: "aave_unavailable" } },
      until,
    );
    expect(skipped.view).toMatchObject({
      label: "Not settled yet",
      sendNow: true,
      dismiss: false,
    });
    expect(skipped.view.text[1]).toContain("until at 1700003600");
    // Released by an earlier build, which freed its notes: it can be cleared.
    expect(
      batchWaitRows(
        [record({ released: true })],
        {},
        { [ID]: { wait: "skipped" } },
        until,
      )[0].view,
    ).toMatchObject({ label: "Not settled", dismiss: true });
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
      [`0x${"04".repeat(32)}`]: { ...label, tier: 16, window: 43200 },
      [`0x${"05".repeat(32)}`]: { ...label, tier: 2 },
      [`0x${"06".repeat(32)}`]: { ...label, window: 600 },
    });
    // Labels saved before tiers (main's, without `tier` and `window`) still read, as they were.
    expect(Object.keys(read)).toEqual([
      ID,
      `0x${"cd".repeat(32)}`,
      `0x${"04".repeat(32)}`,
    ]);
    expect(read[`0x${"cd".repeat(32)}`]).toEqual({ ...label, sentNow: true });
    expect(read[`0x${"04".repeat(32)}`]).toMatchObject({
      tier: 16,
      window: 43200,
    });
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

describe("what a batch slot holds of the balance until it settles, as the swap says an order's", () => {
  const text = (units: bigint) =>
    `${(Number(units) / 1e6).toLocaleString("en-US")} USDC`;
  const hold = (spend: "payment" | "link" | "withdrawal", free: bigint) =>
    slotHold({
      spend,
      whole: 100_000000n,
      change: 95_000000n,
      free,
      until: "5:58 PM",
      text,
    });

  it("the whole note, its change, and what stays free", () => {
    expect(hold("payment", 40_000000n)).toEqual({
      terms: [
        {
          label: "Held until it settles",
          value: "100 USDC · 95 USDC returns after",
        },
        { label: "Still spendable", value: "40 USDC" },
      ],
      note: "This payment holds 100 USDC of your balance until its batch settles or times out (5:58 PM); 95 USDC of it comes back then.",
    });
    expect(hold("payment", 0n).terms[1].value).toBe("0 USDC");
  });

  it("names each kind of spend", () => {
    expect(hold("link", 1n).note).toBe(
      "This payment link holds 100 USDC of your balance until its batch settles or times out (5:58 PM); 95 USDC of it comes back then.",
    );
    expect(hold("withdrawal", 1n).note).toBe(
      "This withdrawal holds 100 USDC of your balance until its batch settles or times out (5:58 PM); 95 USDC of it comes back then.",
    );
  });
});

import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { getAddress } from "ethers";
import sepolia from "../../test-support/sepolia-config.json";
import { validateConfig } from "../config";
import { PositionFundsEntry, type FundsAction } from "./PositionFundsEntry";
import { ActionReview, PendingValue } from "./FundsReview";
import { NOTHING_IN_FLIGHT } from "../position-funds";

const config = validateConfig(sepolia);
const position = config.walletDeployment!.positions[0];
const WALLET = getAddress("0x" + "ab".repeat(20));
const FRESH = getAddress("0x" + "cd".repeat(20));

function entry(
  action: FundsAction,
  changes: Partial<Parameters<typeof PositionFundsEntry>[0]> = {},
) {
  return renderToStaticMarkup(
    <PositionFundsEntry
      action={action}
      config={config}
      position={position}
      choose={() => {}}
      amount="10"
      setAmount={() => {}}
      recipient=""
      setRecipient={() => {}}
      walletAddress={WALLET}
      walletName="Rabby"
      submissionMethod="relayer"
      relayConfigured
      canSubmit
      chooseSubmission={() => {}}
      balance={10n ** 20n}
      shareDecimals={18}
      opened
      busy={false}
      open={() => {}}
      connect={() => {}}
      review={() => {}}
      {...changes}
    />,
  );
}

describe("a withdrawal's destination", () => {
  it("has no default: not even the connected wallet", () => {
    const html = entry("withdraw");
    expect(html).toContain("Choose a wallet");
    expect(html).not.toContain(WALLET.slice(2, 6));
    // Without a destination the review can't open.
    expect(html).toMatch(
      /<button[^>]*class="button primary full-width"[^>]*disabled=""/,
    );
    const chosen = entry("withdraw", { recipient: FRESH });
    expect(chosen).not.toMatch(
      /<button[^>]*class="button primary full-width"[^>]*disabled=""/,
    );
  });
});

describe("a send the panel's position can't cover", () => {
  const [idle, aave] = config.walletDeployment!.positions.filter(
    (p) => p.symbol === "USDC",
  );
  const usdc = (value: number) => BigInt(Math.round(value * 1e6));
  const funds = (idleUnits: number, aaveUnits: number) => [
    {
      id: idle.id,
      mode: "idle" as const,
      total: usdc(idleUnits),
      held: 0n,
      orders: [],
      inFlight: NOTHING_IN_FLIGHT,
    },
    {
      id: aave.id,
      mode: "aave" as const,
      total: usdc(aaveUnits),
      held: 0n,
      orders: [],
      inFlight: NOTHING_IN_FLIGHT,
    },
  ];
  /** A payment request's send of `amount` USDC from `from`, as the app renders it. */
  const send = (
    from: typeof idle,
    list: ReturnType<typeof funds>,
    amount = "900",
  ) =>
    entry("send", {
      position: from,
      amount,
      recipient: "",
      assetAmount: true,
      balance: list.find((p) => p.id === from.id)!.total,
      sendFunds: list,
    });
  const exceeds = "Amount exceeds the available balance.";

  it("held only in Aave, on Idle: names Aave, with a switch", () => {
    const html = send(idle, funds(0, 45115.937338));
    expect(html).toContain("Your Aave position has 45,115.937 USDC.");
    expect(html).toContain("Switch to Aave");
    expect(html).not.toContain(exceeds);
  });

  it("held only in Idle, on Aave: names Idle", () => {
    const html = send(aave, funds(45115.937338, 0));
    expect(html).toContain("Your Idle position has 45,115.937 USDC.");
    expect(html).toContain("Switch to Idle");
    expect(html).not.toContain(exceeds);
  });

  it("split, and only the two together cover it: one at a time", () => {
    const html = send(idle, funds(600, 500));
    expect(html).toContain(
      "Your USDC is split: 600 idle, 500 in Aave. Send from one at a time.",
    );
    expect(html).toContain("Send 500 from Aave");
    expect(html).not.toContain(exceeds);
  });

  it("covered by the position shown: nothing to say", () => {
    const html = send(aave, funds(0, 45115.937338));
    expect(html).not.toContain("funds-shortfall");
    expect(html).not.toContain(exceeds);
    // The available balance, down to a stablecoin's three places.
    expect(html).toContain("45,115.937<");
  });

  it("more than the asset holds: exceeds the balance", () => {
    const html = send(idle, funds(300, 500));
    expect(html).toContain(exceeds);
    expect(html).not.toContain("funds-shortfall");
  });
});

describe("a deposit's amount", () => {
  it("waits for sponsorship without blocking wallet connection", () => {
    const checking = { checkingSponsorship: true };
    const html = entry("deposit", checking);
    expect(html).toMatch(
      /<button[^>]*class="button primary full-width"[^>]*disabled="">Checking relayer…/,
    );
    expect(
      entry("deposit", { ...checking, walletAddress: undefined }),
    ).toContain("Connect wallet");
  });

  it("nudges an exact amount towards a round one", () => {
    expect(entry("deposit", { amount: "1234.56" })).toContain(
      `Shield 1,200 ${position.symbol}`,
    );
    expect(entry("deposit", { amount: "1200" })).not.toContain(
      "Round amounts blend in",
    );
  });
});

describe("the review's acknowledgement", () => {
  const review = (kinds: ("privacy" | undefined)[]) =>
    renderToStaticMarkup(
      <ActionReview
        review={
          {
            title: "Review withdrawal",
            symbol: "USDC",
            amount: "10 USDC shares",
            summaryTitle: "Withdrawal terms",
            network: "Sepolia",
            caption: "Withdrawal",
            details: [],
            terms: [],
            recipientCheck: {
              warnings: kinds.map((kind, i) => ({
                level: "warning" as const,
                message: `warning ${i}`,
                kind,
              })),
              remember: async () => {},
            },
          } as never
        }
        busy={false}
        confirm={() => {}}
      />,
    );
  it("names what a privacy warning is about", () => {
    expect(review(["privacy"])).toContain("I understand what this can link");
    expect(review([undefined])).toContain(
      "I checked the whole address with the recipient",
    );
    expect(review([undefined, "privacy"])).toContain(
      "I checked the whole address with the recipient, and I understand what this can link",
    );
  });
});

describe("a review's buttons", () => {
  const render = (
    props: Pick<Parameters<typeof ActionReview>[0], "confirm" | "submit">,
  ) =>
    renderToStaticMarkup(
      <ActionReview
        review={{
          title: "Review swap",
          symbol: "USDC",
          amount: "10 USDC",
          summaryTitle: "Order terms",
          network: "Sepolia",
          details: [],
          terms: [],
          note: "",
          confirmLabel: "Confirm withdrawal",
        }}
        busy={false}
        {...props}
      />,
    );
  const buttons = (html: string) =>
    [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map(([, label]) =>
      label.replace(/<[^>]*>/g, "").trim(),
    );
  it("offer no Cancel or Edit details: the panel's ✕ closes a review", () => {
    for (const shown of [
      buttons(render({ confirm: () => {} })),
      buttons(render({ submit: { label: "Submit swap", submit: () => {} } })),
      buttons(render({})),
    ]) {
      expect(shown).not.toContain("Cancel");
      expect(shown).not.toContain("Edit details");
    }
    expect(buttons(render({ confirm: () => {} }))).toContain(
      "Confirm withdrawal",
    );
    expect(
      buttons(render({ submit: { label: "Submit swap", submit: () => {} } })),
    ).toContain("Submit swap");
  });
  it("leave no empty row where nothing is left to press", () => {
    // Neither a confirm nor the ticket's button (a quote already taken, or a review that can't
    // go ahead): nothing under the terms, and the ✕ to close it.
    expect(render({})).not.toContain("action-feedback");
    expect(render({ confirm: () => {} })).toContain("action-feedback");
  });
});

describe("a review still being prepared", () => {
  const draft = {
    title: "Review transfer",
    symbol: "USDC" as const,
    amount: "",
    summaryTitle: "Transfer terms",
    network: "Sepolia",
    details: [{ label: "From", value: "USDC · Idle" }],
    terms: [
      { label: "They receive", value: <PendingValue /> },
      { label: "Public", value: "Only that a private payment happened" },
    ],
    note: "",
    confirmLabel: "Confirm transfer",
    pending: "Getting fee…",
  };
  /** The buttons under the review (after its panels' own tabs), "(disabled)" where they are. */
  const actions = (html: string) =>
    [
      ...html
        .slice(html.indexOf("action-feedback"))
        .matchAll(/<button([^>]*)>(.*?)<\/button>/g),
    ].map(
      ([, attributes, label]) =>
        `${label.replace(/<[^>]*>/g, "").trim()}${attributes.includes("disabled") ? " (disabled)" : ""}`,
    );
  it("shows what is known, with placeholders, and a confirm button that says what it waits for", () => {
    const html = renderToStaticMarkup(
      <ActionReview review={draft} busy confirm={() => {}} />,
    );
    expect(actions(html)).toEqual(["Getting fee… (disabled)"]);
    expect(html).toContain("Only that a private payment happened");
    // The fee row and the amount still being read: a placeholder each, read out as "Updating…".
    expect(html.match(/review-pending-value/g)).toHaveLength(2);
    expect(html).toContain("Updating…");
    // An empty note leaves no empty paragraph.
    expect(html).not.toContain('<p class="fine-print"></p>');
  });
  it("beside the swap ticket, leaves the waiting to the ticket's own button", () => {
    const html = renderToStaticMarkup(
      <ActionReview
        review={draft}
        busy
        submit={{ label: "Checking…", submit: () => {}, disabled: true }}
      />,
    );
    expect(html).toContain("review-pending-button review-ticket-submit");
  });
  it("says why preparing stopped, with a retry and the way back", () => {
    const html = renderToStaticMarkup(
      <ActionReview
        review={draft}
        busy={false}
        failure={{ text: "Relayer busy", retry: () => {}, back: () => {} }}
      />,
    );
    expect(html).toMatch(/role="alert"[^>]*>Relayer busy</);
    expect(actions(html)).toEqual(["Try again", "Back to details"]);
    expect(
      renderToStaticMarkup(
        <ActionReview
          review={draft}
          busy={false}
          failure={{
            text: "Approve in your wallet",
            notice: true,
            retry: () => {},
            back: () => {},
          }}
        />,
      ),
    ).toMatch(/role="status"[^>]*>Approve in your wallet</);
  });
});

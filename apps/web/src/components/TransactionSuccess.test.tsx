import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { TransactionSuccess } from "./TransactionSuccess";

const render = (props: Partial<Parameters<typeof TransactionSuccess>[0]>) =>
  renderToStaticMarkup(
    <TransactionSuccess
      amountLabel="Sent"
      amount="25 USDC"
      description="Payment sent"
      close={vi.fn()}
      {...props}
    />,
  );

it("offers both the link and payment file", () => {
  const html = render({
    paymentLink: "https://app.example/#payment=abc",
    paymentFile: { name: "p.json", text: "{}" },
  });
  expect(html).toContain("Copy link");
  expect(html).toContain("https://app.example/#payment=abc");
  expect(html).toContain("Download payment file");
});

it("offers the payment's file when no link can carry it", () => {
  const html = render({ paymentFile: { name: "p.json", text: "{}" } });
  expect(html).toContain("Download payment file");
  expect(html).toContain("Open a transfer");
  expect(html).not.toContain("Copy link");
});

it("shows good news as a calm note, and only a warning as an alert", () => {
  const html = renderToStaticMarkup(
    <TransactionSuccess
      amountLabel="Queued"
      amount="101 USDC"
      description="It settles when the relayer has enough actions for a batch."
      paymentLink="https://app.sealpool.app/#payment=x"
      note="Added to a batch. The link works once the batch settles; follow it in Activity."
      close={() => {}}
    />,
  );
  expect(html).toContain("transaction-completion-note");
  expect(html).toContain("Added to a batch.");
  expect(html).not.toContain('role="alert"');
  expect(html).not.toContain("form-error");
  const warned = renderToStaticMarkup(
    <TransactionSuccess
      amountLabel="Sent"
      amount="1 USDC"
      description="Sent."
      notice="Send the link yourself: the payment may not arrive by itself."
      close={() => {}}
    />,
  );
  expect(warned).toContain('role="alert"');
});

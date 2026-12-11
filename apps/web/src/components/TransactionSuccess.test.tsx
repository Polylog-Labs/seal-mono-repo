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

it("shows a payment's link to copy", () => {
  const html = render({
    paymentLink: "https://app.example/#payment=abc",
    paymentFile: { name: "p.json", text: "{}" },
  });
  expect(html).toContain("Copy link");
  expect(html).toContain("https://app.example/#payment=abc");
  expect(html).not.toContain("Download payment file");
});

it("offers the payment's file when no link can carry it", () => {
  const html = render({ paymentFile: { name: "p.json", text: "{}" } });
  expect(html).toContain("Download payment file");
  expect(html).toContain("Open a transfer");
  expect(html).not.toContain("Copy link");
});

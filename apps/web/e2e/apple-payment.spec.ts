import { expect, test } from "./fixtures/test";
import { fundedAccount } from "./fixtures/phone-reviews";
import { mockAppleBridge } from "./fixtures/apple-bridge";
import { shot } from "./fixtures/account-setup";

const receipt = "/e2e/fixtures/transfer-presentation.html?mode=payment";

test("a receipt offers a file alongside Copy link and survives share sheet cancellation @app", async ({
  page,
}, info) => {
  await mockAppleBridge(page);
  await page.goto(receipt);
  const button = page.getByRole("button", {
    name: "Share payment file",
  });
  await expect(button).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy link" })).toBeVisible();
  await shot(page, info.project.name + "-SharePayment");
  await page.evaluate(() => {
    const create = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (data) => {
      if (data instanceof Blob)
        document.documentElement.dataset.fileType = data.type;
      return create(data);
    };
    document.addEventListener(
      "click",
      (event) => {
        const link = event.target;
        if (link instanceof HTMLAnchorElement && link.protocol === "blob:") {
          document.documentElement.dataset.suggestedFile = link.download;
        }
      },
      true,
    );
  });
  await button.click();
  await expect(page.locator("html")).toHaveAttribute(
    "data-suggested-file",
    /\.sealpayment$/,
  );
  await expect(page.locator("html")).toHaveAttribute(
    "data-file-type",
    "application/vnd.sealpool.payment+json",
  );
  await expect(button).toBeEnabled();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.evaluate(() => {
    document.documentElement.dataset.exportResult = "failed";
  });
  await button.click();
  await expect(page.getByRole("alert")).toBeVisible();
  await page.evaluate(() => {
    document.documentElement.dataset.exportResult = "completed";
  });
  await button.click();
  await expect(button).toBeEnabled();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("Telegram only receives a compact payment code after a Mac user chooses it @mac", async ({
  page,
}) => {
  await mockAppleBridge(page);
  await page.goto(receipt + "&compact");
  const html = page.locator("html");
  const telegram = page.getByRole("button", { name: "Telegram" });
  await expect(telegram).toBeVisible();
  await expect(html).not.toHaveAttribute("data-telegram-opened");
  await page.evaluate(
    () => (document.documentElement.dataset.telegramFailed = "1"),
  );
  await telegram.click();
  await expect(html).toHaveAttribute("data-telegram-opened", "226");
  await expect(page.getByRole("alert")).toContainText("Copy the payment link");
  await page.evaluate(
    () => delete document.documentElement.dataset.telegramFailed,
  );
  await telegram.click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.goto(receipt.replace("mode=payment", "mode=claim") + "&compact");
  await expect(page.getByRole("button", { name: "Copy link" })).toBeVisible();
  await expect(telegram).toHaveCount(0);
});

test("mobile web shares only the selected attachment and respects cancellation @phone", async ({
  page,
}, info) => {
  test.skip(info.project.name !== "Safari");
  await page.addInitScript(() => {
    Object.defineProperties(navigator, {
      canShare: { value: ({ files }: ShareData) => files?.length === 1 },
      share: {
        value: async (data: ShareData) => {
          document.documentElement.dataset.attachment = JSON.stringify({
            kind: Object.keys(data),
            name: data.files?.[0]?.name,
            body: await data.files?.[0]?.text(),
          });
          throw new DOMException("Cancelled", "AbortError");
        },
      },
    });
  });
  await page.goto(receipt);
  const downloads: string[] = [];
  page.on("download", (file) => downloads.push(file.suggestedFilename()));
  const share = page.getByRole("button", { name: "Share payment file" });
  await share.click();
  await expect(page.locator("html")).toHaveAttribute(
    "data-attachment",
    JSON.stringify({
      kind: ["files"],
      name: "seal-transfer-Payment-2026-12-04.sealpayment",
      body: JSON.stringify({ version: 1, payload: "0x01" }),
    }),
  );
  await expect(share).toBeEnabled();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(downloads).toEqual([]);
});

test("a cold payment document waits for unlock, then opens the confirmed direct payment once @app", async ({
  page,
}) => {
  await mockAppleBridge(page);
  await fundedAccount(page, { incomingDocument: true });
  await expect(
    page.getByText("Payment received", { exact: true }).first(),
  ).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-consumed", "1");
  await expect(page.locator(".transaction-completion-receipt")).toContainText(
    "25 USDC",
  );
  await expect(page.getByRole("button", { name: /^Claim/ })).toHaveCount(0);
});

test("a warm payment file cannot import a bearer key or clear the next document @app", async ({
  page,
}) => {
  await mockAppleBridge(page);
  await fundedAccount(page);
  await page.evaluate(() => {
    for (const detail of [
      null,
      JSON.stringify({
        kind: "link",
        format: "seal-payment",
        stack: "hash-based",
        chainId: 1,
        pool: "0x00",
        position: "0",
        shares: "1",
        commitment: "0",
        linkSk: [1],
      }),
    ])
      window.dispatchEvent(new CustomEvent("mock-payment", { detail }));
  });
  const notice = page.locator(".payment-document-notice");
  for (const id of ["1", "2"]) {
    await expect(notice).toContainText("isn’t a SEAL payment file");
    await notice.getByRole("button", { name: "Dismiss" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-consumed", id);
  }
  await expect(notice).toHaveCount(0);
  await expect(page.getByTestId("private-balance")).toHaveText(/^\$25\.00/);
});

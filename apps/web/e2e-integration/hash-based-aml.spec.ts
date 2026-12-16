/**
 * The AML report on the hash-based pool, end to end: an account made in the UI, its activity made
 * on the fork with the SDK and the pinned Node prover (two deposits, a reclaimable payment, a direct
 * payment and a withdrawal), then More → AML generates the PDF with real key proofs in the browser.
 * A fresh context with no account verifies it on /verify, and refuses a copy whose statement was
 * changed by one character.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { createAccount, recoveryWords } from "../e2e/fixtures/account-setup";
import { watchProblems } from "./fixtures/app";
import { fundedWallet } from "./fixtures/environment";

async function openAml(page: Page) {
  const more = page
    .getByRole("banner")
    .getByRole("button", { name: "More", exact: true });
  await more.click();
  await page
    .locator(`#${await more.getAttribute("aria-controls")}`)
    .getByRole("button", { name: "Proof of funds", exact: true })
    .click();
  await expect(
    page.getByRole("heading", {
      level: 2,
      name: "Proof of funds",
      exact: true,
    }),
  ).toBeVisible();
  return page.locator(".aml-page");
}

/** The statement's entries of `type`: the type leads each row's "Type and counterparty" cell. */
const entries = (statement: Locator, type: string) =>
  statement
    .getByRole("row")
    .filter({ has: statement.page().getByText(type, { exact: true }) });

test("a new account explains why it cannot download a proof of funds yet", async ({
  page,
}) => {
  await page.goto("/");
  await createAccount(page);
  const aml = await openAml(page);
  const yours = aml.getByRole("region", { name: "Generate report" });
  // Account creation already downloaded the recovery sheet.
  let downloaded = false;
  page.once("download", () => {
    downloaded = true;
  });
  await yours.getByRole("button", { name: "Generate report" }).click();
  await expect(yours.getByRole("alert")).toContainText(
    "Include a deposit or a claimed payment.",
    { timeout: 60_000 },
  );
  await expect(
    aml.getByRole("region", { name: "What your report contains" }),
  ).toHaveCount(0);
  expect(downloaded).toBe(false);
});

test("an AML report made in the app verifies on /verify, and a changed copy doesn't", async ({
  browser,
}, info) => {
  test.setTimeout(900_000);
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const problems = watchProblems(page);
  await page.goto("/");
  const { file } = await createAccount(page);
  const words = await recoveryWords(file);

  // The account's activity, made with the SDK from the same words, in its own process.
  const signer = await fundedWallet({ USDC: "5000" }, "5");
  execFileSync(
    process.execPath,
    [
      "--experimental-strip-types",
      resolve(import.meta.dirname, "fixtures/statement-activity.ts"),
    ],
    {
      env: { ...process.env, SEAL_WORDS: words, SEAL_KEY: signer.privateKey },
      stdio: "inherit",
      timeout: 600_000,
    },
  );

  // Generate in the app.
  await page.reload();
  const aml = await openAml(page);
  const yours = aml.getByRole("region", { name: "Generate report" });
  await yours.getByText("Add a name or reference").click();
  await yours.getByLabel("For", { exact: true }).fill("Example Exchange");
  const downloaded = page.waitForEvent("download", { timeout: 600_000 });
  await yours.getByRole("button", { name: "Generate report" }).click();
  const download = await downloaded;
  expect(download.suggestedFilename()).toMatch(
    /^seal-statement-\d{4}-\d{2}-\d{2}-all\.pdf$/,
  );
  await expect(yours.getByRole("status")).toContainText("Report ready", {
    timeout: 120_000,
  });
  const preview = aml.getByRole("region", {
    name: "What your report contains",
  });
  await expect(preview.getByRole("row")).toHaveCount(6);
  for (const type of ["Deposit", "Payment sent", "Withdrawal"])
    await expect(entries(preview, type).first()).toBeVisible();
  const pdf = readFileSync((await download.path())!);
  // Saving the same proof again shouldn't require generating or proving another report.
  const [copy] = await Promise.all([
    page.waitForEvent("download"),
    yours.getByRole("button", { name: "Save PDF" }).click(),
  ]);
  expect(readFileSync((await copy.path())!)).toEqual(pdf);
  await yours.getByLabel("For", { exact: true }).fill("Another Exchange");
  await expect(yours.getByRole("button", { name: "Save PDF" })).toHaveCount(0);
  await expect(preview).toHaveCount(0);

  // Phones show the report first. Only the explicit save action may bring
  // up the system sheet, and the new audience must be in the exported PDF.
  await page.setViewportSize({ width: 390, height: 844 });
  let downloads = 0;
  page.on("download", () => downloads++);
  await yours.getByRole("button", { name: "Generate report" }).click();
  const save = yours.getByRole("button", { name: "Save PDF" });
  await expect(save).toBeEnabled({ timeout: 600_000 });
  await expect(preview.getByRole("row")).toHaveCount(6);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    390,
  );
  expect(downloads).toBe(0);
  const [mobile] = await Promise.all([
    page.waitForEvent("download"),
    save.click(),
  ]);
  expect(readFileSync((await mobile.path())!, "latin1")).toContain(
    '"audience": "Another Exchange"',
  );
  expect(downloads).toBe(1);

  const changed = Buffer.from(
    pdf
      .toString("latin1")
      .replace(
        '"audience": "Example Exchange"',
        '"audience": "Example Exchangf"',
      ),
    "latin1",
  );
  expect(changed.equals(pdf)).toBe(false);
  const tampered = info.outputPath("tampered.pdf");
  await writeFile(tampered, changed);
  expect(problems).toEqual([]);

  // Verify without an account.
  const recipient = await browser.newContext();
  const check = await recipient.newPage();
  await check.goto("/verify");
  await expect(check.getByRole("heading", { level: 1 })).toContainText(
    "Proof of funds",
  );
  const choose = check.getByLabel("Choose a report");
  await choose.setInputFiles((await download.path())!);
  await check.getByRole("button", { name: "Verify", exact: true }).click();
  const verdict = check.locator(".statement-verdict");
  await expect(verdict).toContainText("Verified", { timeout: 300_000 });
  await expect(verdict).not.toContainText("Not verified");
  await expect(
    entries(check.locator(".statement-view"), "Withdrawal"),
  ).toBeVisible();
  // Addresses show short, with the full address in their title.
  await expect(
    check
      .locator(".statement-view")
      .getByTitle(signer.address, { exact: true })
      .first(),
  ).toBeVisible();

  await choose.setInputFiles(tampered);
  await check.getByRole("button", { name: "Verify", exact: true }).click();
  await expect(check.locator(".statement-verdict")).toContainText(
    "Not verified",
    { timeout: 300_000 },
  );
  await expect(check.locator(".statement-verdict")).toContainText(
    "doesn’t sign this statement",
  );
  await recipient.close();
  await context.close();
});

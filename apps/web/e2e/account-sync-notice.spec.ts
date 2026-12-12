import { expect, test } from "./fixtures/test";

test("Transfers keeps completed and current blocks distinct while discovery is incomplete", async ({
  page,
}, info) => {
  await page.goto("/sandbox");
  await expect(page.locator(".app-shell")).toBeVisible();
  await page.evaluate(async () => {
    const path = "/e2e/fixtures/account-sync-notice.tsx";
    const fixture = await import(/* @vite-ignore */ path);
    (window as any).transferSync = fixture.mountTransferSync();
    (window as any).transferSync.show({
      phase: "delivery",
      lastSyncedBlock: 100,
      currentBlock: 120,
      targetBlock: 120,
      scannedThrough: 120,
      startedAt: Date.now(),
    });
  });
  const panel = page.getByRole("region", { name: "Transfer synchronization" });
  const details = panel.locator(".transfer-sync-details");
  await expect(details).toBeHidden();
  await expect(panel.getByRole("status")).toHaveText(
    "Checking private transfers",
  );
  await expect(panel.getByRole("button", { name: "Sync now" })).toBeDisabled();
  await panel.getByRole("button", { name: "Sync details" }).click();
  await expect(details).toBeVisible();
  await expect(details.locator("dl > div")).toHaveText([
    "Last block synced100",
    "Current block120",
    "Blocks read through120",
    "Scan target120",
  ]);
  await panel.getByRole("button", { name: "Hide details" }).click();
  await expect(details).toBeHidden();
  await page.evaluate(() =>
    (window as any).transferSync.show({ phase: "incomplete" }),
  );
  await expect(panel.getByRole("status")).toHaveText("Sync incomplete");
  await expect(panel.locator(".transfer-sync-message").last()).toContainText(
    "Saved transfers are still shown",
  );
  await panel.getByRole("button", { name: "Sync details" }).click();
  await expect(details.locator("dl > div").first()).toHaveText(
    "Last block synced100",
  );
  await expect(panel).toContainText(
    "Receive transfers by importing the sender’s encrypted file.",
  );
  await panel.getByRole("button", { name: "Sync now" }).click();
  expect(
    await page.evaluate(() => (window as any).transferSync.retries()),
  ).toBe(1);
  await panel.getByRole("button", { name: "Hide details" }).click();
  await page.evaluate(() =>
    (window as any).transferSync.show({ phase: "ready", lastSyncedBlock: 120 }),
  );
  await expect(panel.getByRole("status")).toHaveText("Blockchain scanned");
  await expect(panel.locator(".transfer-sync-message")).toHaveCount(1);
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(details).toBeHidden();
    expect((await panel.boundingBox())!.height).toBeLessThan(130);
    await panel.screenshot({ path: info.outputPath(`sync-${width}.png`) });
    await panel.getByRole("button", { name: "Sync details" }).focus();
    await page.keyboard.press("Enter");
    await expect(details).toBeVisible();
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
      true,
    );
    await panel.screenshot({
      path: info.outputPath(`sync-details-${width}.png`),
    });
    await panel.getByRole("button", { name: "Hide details" }).click();
  }
});

for (const width of [390, 1440]) {
  test(`background checks stay silent and outage warnings do not move the account at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/sandbox");
    await expect(page.locator(".app-shell")).toBeVisible();
    await page.evaluate(async () => {
      const path = "/e2e/fixtures/account-sync-notice.tsx";
      const module = await import(/* @vite-ignore */ path);
      (window as any).syncTest = module.mountAccountSyncNotice();
    });
    const account = page.getByRole("region", { name: "Saved account" });
    const warning = page.getByRole("status", {
      name: "Account synchronization",
    });
    await expect(account).toContainText("100 USDC");
    const original = await account.boundingBox();
    for (const now of [3000, 10000, 30000]) {
      await page.evaluate(
        (now) => (window as any).syncTest.show("", 1000, now),
        now,
      );
      await expect(warning).toHaveCount(0);
      expect(await account.boundingBox()).toEqual(original);
    }
    await page.evaluate(() => (window as any).syncTest.show("", 1000, 31000));
    await expect(warning).toContainText("Saved balances shown · refreshing");
    expect(await account.boundingBox()).toEqual(original);
    const bounds = await warning.boundingBox();
    expect(bounds!.height).toBeLessThan(100);
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    await page.evaluate(() =>
      (window as any).syncTest.show("Network unavailable", 0, 32000),
    );
    await expect(warning).toContainText(
      "Saved balances shown · refresh delayed",
    );
    await warning.getByRole("button", { name: "Retry sync" }).click();
    expect(await page.evaluate(() => (window as any).syncTest.retries())).toBe(
      1,
    );
    await page.evaluate(() =>
      (window as any).syncTest.show("Network unavailable", 32000, 33000),
    );
    await expect(
      warning.getByRole("button", { name: "Retrying…" }),
    ).toBeDisabled();
    expect(await account.boundingBox()).toEqual(original);
    await page.evaluate(() => (window as any).syncTest.show("", 0, 34000));
    await expect(warning).toHaveCount(0);
    expect(await account.boundingBox()).toEqual(original);
    await expect(account).toContainText("100 USDC");
  });
}

test("a long scan stays quiet while advancing and warns only when progress stalls", async ({
  page,
}) => {
  await page.goto("/sandbox");
  await expect(page.locator(".app-shell")).toBeVisible();
  await page.clock.setFixedTime(new Date(1000));
  await page.evaluate(async () => {
    const fixture = await import(
      /* @vite-ignore */ "/e2e/fixtures/account-sync-notice.tsx"
    );
    (window as any).syncTest = fixture.mountAccountSyncNotice();
  });
  const warning = page.getByRole("status", { name: "Account synchronization" });
  for (const now of [31000, 61000, 91000]) {
    await page.clock.setFixedTime(new Date(now));
    await page.evaluate(
      (now) =>
        (window as any).syncTest.show("", 1000, now, {
          phase: "blocks",
          scannedThrough: now,
        }),
      now,
    );
    await expect(warning).toHaveCount(0);
  }
  await page.evaluate(() =>
    (window as any).syncTest.show("", 1000, 121000, {
      phase: "blocks",
    }),
  );
  await expect(warning).toBeVisible();
  await page.clock.setFixedTime(new Date(122000));
  await page.evaluate(() =>
    (window as any).syncTest.show("", 1000, 122000, {
      phase: "recovery",
    }),
  );
  await expect(warning).toHaveCount(0);
  await page.evaluate(() =>
    (window as any).syncTest.show("", 1000, 200000, {
      phase: "ready",
    }),
  );
  await expect(warning).toHaveCount(0);
});

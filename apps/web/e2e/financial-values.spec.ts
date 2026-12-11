import { expect, test } from "./fixtures/test";

// Panels dock beside the page instead of covering it, so the page stays live.
test("a balance beside a docked panel shows principal and updates live", async ({
  page,
}) => {
  await page.goto("/sandbox");
  await expect(page.locator(".app-shell")).toBeVisible();
  await page.evaluate(async () => {
    const modalPath = "/src/modal-state.ts";
    const { registerModal } = await import(/* @vite-ignore */ modalPath);
    const dialog = document.createElement("div");
    document.body.append(dialog);
    const unregister = registerModal(dialog);
    (window as any).closeBalanceDialog = () => {
      unregister();
      dialog.remove();
    };
    const fixturePath = "/e2e/fixtures/live-values.tsx";
    const { mountLiveValues } = await import(/* @vite-ignore */ fixturePath);
    (window as any).showLiveValues = mountLiveValues();
    (window as any).showLiveValues({ balance: 12500.12345678 });
  });
  const balance = page
    .locator("#live-values-fixture")
    .getByTestId("private-balance");
  await expect(balance).toHaveText("$12,500.12345678");
  await page.evaluate(() =>
    (window as any).showLiveValues({ balance: 20000.87654321 }),
  );
  // The open panel doesn't pause the page: the new value shows at once.
  await expect(balance).toHaveText("$20,000.87654321");
  await page.evaluate(() => (window as any).closeBalanceDialog());
  await expect(balance).toHaveText("$20,000.87654321");
});

for (const pool of [false, true]) {
  for (const demo of [false, true]) {
    test(`${pool ? "pool" : "overview"} ${demo ? "simulated" : "live"} yield renders the actual estimate in every decimal place`, async ({
      page,
    }) => {
      const start = new Date("2026-10-01T00:00:00Z");
      await page.clock.install({ time: start });
      await page.goto("/sandbox");
      await expect(page.locator(".app-shell")).toBeVisible();
      await page.clock.pauseAt(new Date(start.getTime() + 60_000));
      await page.evaluate(async () => {
        const path = "/e2e/fixtures/live-values.tsx";
        const fixture = await import(/* @vite-ignore */ path);
        (window as any).showLiveValues = fixture.mountLiveValues();
      });
      const balanceView = page
        .locator("#live-values-fixture")
        .getByTestId(pool ? "pool-balance" : "private-balance");

      for (const [balance, apr] of [
        [765863.35, 0.045],
        [31415.926535, 0.03],
        [25000.00999998, 0.045],
        [9.99999998, 0.5],
        [100.12345678, 0.03],
        [0.01, 0.03],
        [100.12345678, 0],
        [765863.35, -0.2],
      ]) {
        const fetchedAt = await page.evaluate(
          (props) => {
            const fetchedAt = Date.now();
            (window as any).showLiveValues({
              ...props,
              fetchedAt,
              holdingsKey: `yield-${fetchedAt}`,
            });
            return fetchedAt;
          },
          { balance, apr, pool, demo },
        );
        await expect(balanceView).toBeVisible();
        const format = (value: number) => {
          const [whole, fraction] = value.toFixed(8).split(".");
          return `$${Number(whole).toLocaleString("en-US")}.${fraction}`;
        };
        await expect(balanceView).toHaveText(format(balance));
        // Visibility observers run on real browser frames, independently of
        // Playwright's paused clock. Let visibility settle before sampling.
        await balanceView.evaluate(
          (element) =>
            new Promise<void>((resolve) => {
              const observer = new IntersectionObserver(([entry]) => {
                if (!entry.isIntersecting) return;
                observer.disconnect();
                resolve();
              });
              observer.observe(element);
            }),
        );
        let previousTime = 0;
        // Sample complete display frames; every digit must match the same
        // estimate, including cents carries, tiny yields and borrowing costs.
        for (const elapsed of [16, 32, 64, 256, 512, 1024, 2048]) {
          await page.clock.runFor(elapsed - previousTime);
          expect(await page.evaluate(() => Date.now())).toBe(
            fetchedAt + elapsed,
          );
          const interest = (apr * (elapsed / 1000)) / (365 * 24 * 60 * 60);
          const expected = balance * (demo ? Math.exp(interest) : 1 + interest);
          await expect(
            balanceView,
            `${elapsed} ms at ${balance} USD and ${apr} APR`,
          ).toHaveText(format(expected));
          previousTime = elapsed;
        }
      }
    });
  }
}

test("Sepolia shows mainnet references without a testnet-rate dropdown", async ({
  page,
}) => {
  await page.route("**/api/market?kind=rates*", (route) =>
    route.fulfill({
      json: {
        rates: ["USDC", "USDT"].map((symbol) => ({
          symbol,
          apr: 0.045,
          fetchedAt: Date.now(),
        })),
      },
    }),
  );
  await page.goto("/sandbox");
  await expect(page.locator(".app-shell")).toBeVisible();
  await page.evaluate(async () => {
    const path = "/e2e/fixtures/live-values.tsx";
    const { mountLiveValues } = await import(/* @vite-ignore */ path);
    const config = await (await fetch("/preview-config.json")).json();
    mountLiveValues()({
      apr: 0.52,
      netApy: 0.6792,
      testnet: true,
      referenceConfig: { ...config, chainId: 11155111, testAssets: true },
    });
  });
  const fixture = page.locator("#live-values-fixture");
  await expect(fixture.locator(".reference-yields")).toContainText(
    "Mainnet reference APY",
  );
  await expect(fixture.locator(".reference-yields")).toContainText("4.60%");
  await expect(fixture.getByTestId("private-balance")).toContainText(
    "$12,500.00",
  );
  await expect(fixture.getByText(/67.92%/)).not.toBeVisible();
  await expect(fixture.locator(".testnet-rate-details")).toHaveCount(0);
  await expect(fixture.locator(".yield-disclosure")).toHaveCount(0);
});

test("saved principal appears before yield rates, with explicit loading and confirmed zero", async ({
  page,
}) => {
  await page.clock.install();
  await page.goto("/sandbox");
  await expect(page.locator(".app-shell")).toBeVisible();
  await page.evaluate(async () => {
    const path = "/e2e/fixtures/live-values.tsx";
    const fixture = await import(/* @vite-ignore */ path);
    (window as any).showLiveValues = fixture.mountLiveValues();
    (window as any).showLiveValues({ loading: true });
  });
  const fixture = page.locator("#live-values-fixture");
  const show = (props: Record<string, unknown>) =>
    page.evaluate((props) => (window as any).showLiveValues(props), props);
  await expect(fixture.getByTestId("private-balance-skeleton")).toBeVisible();
  await show({
    loading: false,
    paused: true,
    status: "Saved balance · checking chain",
  });
  await expect(fixture.getByTestId("private-balance")).toContainText(
    "$12,500.00",
  );
  await expect(fixture).toContainText("Saved balance · checking chain");
  const tail = fixture.getByTestId("private-balance-tail-skeleton");
  await expect(tail).toHaveCount(0);
  await expect(fixture.getByTestId("private-balance")).toHaveText(
    /\$12,500\.\d{8}/,
  );
  await show({ apr: 0.045 });
  await page.clock.runFor(32);
  const balance = fixture.getByTestId("private-balance");
  await expect(balance).toBeVisible();
  const first = await balance.innerText();
  await page.clock.runFor(1000);
  expect(await balance.innerText()).not.toBe(first);
  await expect(tail).toHaveCount(0);
  const estimatedBefore = await balance.innerText();
  await page.clock.fastForward(300000);
  expect(await balance.innerText()).not.toBe(estimatedBefore);
  await expect(balance).toContainText("$12,500.00");
  await expect(tail).toHaveCount(0);
  await expect(fixture.getByTestId("private-balance-skeleton")).toHaveCount(0);
  await show({
    apr: 0.045,
    paused: true,
    status: "Saved balance · refreshing",
  });
  await expect(fixture.getByTestId("private-balance")).toContainText(
    "$12,500.00",
  );
  await show({ balance: 0, apr: 0, holdingsKey: "confirmed-empty" });
  await page.clock.runFor(32);
  await expect(balance).toContainText("$0.00");
  await expect(tail).toHaveCount(0);
  await expect(fixture).toContainText("0.00%");
  await show({ balance: 0, loading: true, holdingsKey: "different-account" });
  await expect(fixture.getByTestId("private-balance-skeleton")).toBeVisible();
  await expect(fixture).not.toContainText("$0.00");
  await show({ balance: 0, unavailable: true });
  await expect(balance).toHaveText("Balance not synced");
  // No USD figure yet: the loading state, never "unavailable" and never token amounts.
  await show({ balance: 12500, valuationComplete: false });
  await expect(fixture.getByTestId("private-balance-skeleton")).toBeVisible();
  await expect(fixture).not.toContainText("Valuation unavailable");
  await expect(fixture).not.toContainText("$12,500");
});

test("yield digits keep real cents and respect flat rates, costs and privacy", async ({
  page,
}) => {
  await page.clock.install();
  await page.goto("/sandbox");
  await expect(page.locator(".app-shell")).toBeVisible();
  await page.evaluate(async () => {
    const path = "/e2e/fixtures/live-values.tsx";
    const fixture = await import(/* @vite-ignore */ path);
    (window as any).showLiveValues = fixture.mountLiveValues();
  });
  const show = (props: Record<string, unknown>) =>
    page.evaluate((props) => (window as any).showLiveValues(props), props);
  const fixture = page.locator("#live-values-fixture");
  const balance = fixture.getByTestId("private-balance");
  const tail = fixture.getByTestId("private-balance-tail-skeleton");
  await show({ apr: 0, balance: 100.12345678 });
  await page.clock.runFor(1000);
  await expect(balance).toHaveText("$100.12345678");
  await expect(balance.locator(":scope > span").first()).toHaveText("$100.12");
  await expect(balance.locator(".micro-digits")).toHaveText("345678");
  const typography = await balance.evaluate((element) => {
    const main = getComputedStyle(element.firstElementChild!);
    const tail = getComputedStyle(element.querySelector(".micro-digits")!);
    return {
      mainSize: parseFloat(main.fontSize),
      tailSize: parseFloat(tail.fontSize),
      mainColor: main.color,
      tailColor: tail.color,
    };
  });
  expect(typography.tailSize).toBeLessThan(typography.mainSize);
  expect(typography.tailColor).not.toBe(typography.mainColor);
  await expect(tail).toHaveCount(0);
  await show({ apr: 1e-12 });
  await page.clock.runFor(2000);
  await expect(tail).toHaveCount(0);

  await show({ apr: 0.045, balance: 765863.35 });
  await page.clock.runFor(300);
  const first = Number((await balance.innerText()).replace(/[^\d.]/g, ""));
  let previous = first;
  for (let i = 0; i < 30; i++) {
    await page.clock.runFor(100);
    const next = Number((await balance.innerText()).replace(/[^\d.]/g, ""));
    expect(next).toBeGreaterThanOrEqual(previous);
    previous = next;
  }
  expect(
    Number((await balance.innerText()).replace(/[^\d.]/g, "")),
  ).toBeGreaterThan(first);
  await expect(balance).toHaveText(/\$765,863\.\d{8}/);
  await show({ apr: -0.2, balance: 765863.35, holdingsKey: "net-borrowing" });
  await page.clock.runFor(300);
  const falling = Number((await balance.innerText()).replace(/[^\d.]/g, ""));
  await page.clock.runFor(3000);
  expect(
    Number((await balance.innerText()).replace(/[^\d.]/g, "")),
  ).toBeLessThan(falling);
  await show({ paused: true, apr: 0.045 });
  await expect(tail).toHaveCount(0);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await show({ apr: 0.045, balance: 9000.12 });
  await expect(balance).toHaveText(/\$9,000\.12\d{6}/);
  await page.clock.runFor(300);
  await expect(tail).toHaveCount(0);
  const reduced = (await balance.textContent())!;
  await page.clock.runFor(1000);
  await expect(balance).toHaveText(reduced);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.clock.runFor(1000);
  await expect(balance).not.toHaveText(reduced);
  await show({ apr: 0.045, hidden: true });
  await expect(balance).toHaveText("••••••");
  await expect(tail).toHaveCount(0);
  await show({
    balance: 20.12,
    holdingsKey: "different-account",
    paused: true,
  });
  await expect(balance).toContainText("$20.12");
  await expect(balance).not.toContainText("9,000");
  await expect(tail).toHaveCount(0);
});

test("a balance ticks as soon as its rate arrives, before the viewport observer reports", async ({
  page,
}) => {
  // The observer's first callback comes when the browser gets to it: here, never.
  await page.addInitScript(() => {
    (window as any).IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  });
  await page.clock.install();
  await page.goto("/sandbox");
  await expect(page.locator(".app-shell")).toBeVisible();
  await page.evaluate(async () => {
    const path = "/e2e/fixtures/live-values.tsx";
    const fixture = await import(/* @vite-ignore */ path);
    (window as any).showLiveValues = fixture.mountLiveValues();
    (window as any).showLiveValues({ paused: true, status: "Saved balance" });
  });
  const show = (props: Record<string, unknown>) =>
    page.evaluate((props) => (window as any).showLiveValues(props), props);
  const balance = page
    .locator("#live-values-fixture")
    .getByTestId("private-balance");
  await expect(balance).toHaveText(/\$12,500\.\d{8}/);
  await show({ apr: 0.045 });
  await page.clock.runFor(32);
  const first = await balance.innerText();
  await page.clock.runFor(1000);
  expect(await balance.innerText()).not.toBe(first);
});

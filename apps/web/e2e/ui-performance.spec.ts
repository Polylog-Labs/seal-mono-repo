import { expect, test, type Worker } from "./fixtures/test";
import { openSandboxDeposit } from "./fixtures/account-setup";

test.beforeEach(async ({ page }) => {
  await page.route("**/api/market?kind=rates*", (route) =>
    route.fulfill({
      json: {
        rates: ["USDC", "USDT", "WETH", "WBTC", "wstETH"].map((symbol) => ({
          symbol,
          apr: 0.045,
          fetchedAt: Date.now(),
        })),
      },
    }),
  );
});

test("blocked animation workers retain the static gradient without main-thread animation", async ({
  page,
  context,
}) => {
  await context.route("**/flow-worker.ts?*", (route) =>
    route.abort("blockedbyclient"),
  );
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/sandbox");
  await expect(page.getByTestId("private-balance")).toBeVisible();
  const supported = await page.evaluate(
    async () => !!navigator.gpu && !!(await navigator.gpu.requestAdapter()),
  );
  test.skip(!supported, "This browser has no WebGPU adapter.");
  await expect(page.locator(".balance-card .balance-flow")).not.toHaveAttribute(
    "data-ready",
  );
  await page.getByRole("button", { name: "Hide balance", exact: true }).click();
  await expect(page.getByTestId("private-balance")).toContainText("••••");
  expect(errors).toEqual([]);
});

test("wave rendering continues while busy or docked and pauses offscreen or with reduced motion", async ({
  page,
}) => {
  const workers: Worker[] = [];
  page.on("worker", (worker) => {
    if (worker.url().includes("flow-worker")) workers.push(worker);
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/sandbox");
  const supported = await page.evaluate(
    async () =>
      typeof HTMLCanvasElement.prototype.transferControlToOffscreen ===
        "function" &&
      !!navigator.gpu &&
      !!(await navigator.gpu.requestAdapter()),
  );
  test.skip(!supported, "This browser has no OffscreenCanvas/WebGPU adapter.");
  const canvas = page.locator(".balance-card .balance-flow");
  await expect(canvas).toHaveAttribute("data-ready", "true");
  await expect.poll(() => workers.length).toBeGreaterThan(0);
  for (const worker of workers) {
    await worker.evaluate(() => {
      const scope = globalThis as typeof globalThis & { draws: number };
      scope.draws = 0;
      const submit = GPUQueue.prototype.submit;
      GPUQueue.prototype.submit = function (...args) {
        scope.draws++;
        return submit.apply(this, args);
      };
    });
  }
  const frames = async () =>
    (
      await Promise.all(
        workers.map((worker) =>
          worker.evaluate(() => (globalThis as any).draws || 0),
        ),
      )
    ).reduce((a, b) => a + b, 0);
  await expect.poll(frames).toBeGreaterThan(2);
  // All frames in this interval must come from the worker: the page cannot
  // submit a frame while its JS thread is deliberately occupied.
  const busy = page.evaluate(() => {
    const until = performance.now() + 900;
    while (performance.now() < until) {
      /* simulate heavy account processing */
    }
  });
  const first = await frames();
  await page.waitForTimeout(450);
  expect(await frames()).toBeGreaterThan(first + 3);
  await busy;

  // A docked panel leaves the card visible. Motion must continue beside it.
  const dialog = await openSandboxDeposit(page);
  const card = page.locator(".balance-card");
  await expect(card).toBeInViewport();
  await expect.poll(async () => {
    const [balance, panel] = await Promise.all([
      card.boundingBox(),
      dialog.boundingBox(),
    ]);
    return balance && panel && balance.x + balance.width <= panel.x;
  }).toBe(true);
  const docked = await frames();
  await expect.poll(frames).toBeGreaterThan(docked + 2);
  await dialog.getByRole("button", { name: "Close dialog" }).click();

  const expectPaused = async () => {
    await page.waitForTimeout(100);
    const paused = await frames();
    await page.waitForTimeout(200);
    expect(await frames()).toBe(paused);
    return paused;
  };
  // Move only the canvas so the viewport change reaches the real observer
  // without relying on the account having enough history to scroll.
  const previous = await canvas.evaluate((element) => {
    const saved = element.style.translate;
    element.style.translate = "-200vw";
    return saved;
  });
  await expect(canvas).not.toBeInViewport();
  const offscreen = await expectPaused();
  await canvas.evaluate((element, value) => {
    element.style.translate = value;
  }, previous);
  await expect(canvas).toBeInViewport();
  await expect.poll(frames).toBeGreaterThan(offscreen + 2);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(canvas).toBeHidden();
  const reduced = await expectPaused();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect.poll(frames).toBeGreaterThan(reduced + 2);
  await page.setViewportSize({ width: 390, height: 844 });
  await canvas.scrollIntoViewIfNeeded();
  await expect(canvas).toHaveAttribute("data-ready", "true");
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  expect(errors).toEqual([]);
});

test("live balances avoid repeated formatter allocation and stay quiet while hidden", async ({
  page,
}) => {
  await page.addInitScript(() => {
    (window as any).numberFormats = 0;
    const original = Intl.NumberFormat;
    Intl.NumberFormat = new Proxy(original, {
      construct(target, args) {
        (window as any).numberFormats++;
        return Reflect.construct(target, args);
      },
    });
  });
  await page.goto("/sandbox");
  const balance = page.getByTestId("private-balance");
  await expect(balance).toBeVisible();
  await page.waitForTimeout(300);
  const first = await balance.textContent();
  const formats = await page.evaluate(() => (window as any).numberFormats);
  await expect.poll(() => balance.textContent()).not.toBe(first);
  await page.waitForTimeout(500);
  expect(
    (await page.evaluate(() => (window as any).numberFormats)) - formats,
  ).toBeLessThan(5);
  await page.getByRole("button", { name: "Hide balance" }).click();
  await expect(balance).toContainText("••••");
  await page.getByRole("button", { name: "Show balance" }).click();
  const resumed = await balance.textContent();
  await expect.poll(() => balance.textContent()).not.toBe(resumed);
});

test("skeleton shimmer uses transforms and respects reduced motion", async ({
  page,
}) => {
  await page.goto("/sandbox");
  await expect(page.locator(".app-shell")).toBeVisible();
  await page.evaluate(() => {
    const element = document.createElement("span");
    element.className = "balance-skeleton balance-skeleton-stat";
    element.dataset.testid = "shimmer-probe";
    document.querySelector(".app-shell")!.append(element);
  });
  const shimmer = page.getByTestId("shimmer-probe");
  const frames = await shimmer.evaluate((element) => {
    const effect = element.getAnimations({ subtree: true })[0]
      ?.effect as KeyframeEffect;
    return effect.getKeyframes();
  });
  expect(
    frames.every((frame) => frame.transform && !frame.backgroundPosition),
  ).toBe(true);
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(
    await shimmer.evaluate(
      (element) => getComputedStyle(element, "::after").animationName,
    ),
  ).toBe("none");
});

test("balance digits follow frames without React commits or offscreen work", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const raf = window.requestAnimationFrame.bind(window);
    (window as any).balanceFrameCosts = [];
    window.requestAnimationFrame = (callback) =>
      raf((time) => {
        const start = performance.now();
        callback(time);
        (window as any).balanceFrameCosts.push(performance.now() - start);
      });
  });
  await page.goto("/e2e/fixtures/balance-animation.html");
  const balance = page.getByTestId("private-balance");
  await expect(balance).toContainText("$12,500.01");
  await page.waitForTimeout(100);
  const commits = await page.evaluate(() => {
    (window as any).balanceSamples = [];
    (window as any).balanceFrameCosts = [];
    new MutationObserver(() => {
      const text = document.querySelector(
        '[data-testid="private-balance"]',
      )!.textContent!;
      (window as any).balanceSamples.push(Number(text.replace(/[^\d.]/g, "")));
    }).observe(document.querySelector('[data-testid="private-balance"]')!, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    return (window as any).balanceCommits;
  });
  await page
    .getByRole("textbox", { name: "Amount" })
    .pressSequentially("123456789", { delay: 20 });
  await expect(page.getByRole("textbox", { name: "Amount" })).toHaveValue(
    "123456789",
  );
  await page.waitForTimeout(1000);
  const result = await page.evaluate(() => ({
    samples: (window as any).balanceSamples as number[],
    commits: (window as any).balanceCommits as number,
    costs: (window as any).balanceFrameCosts as number[],
  }));
  expect(result.samples.length).toBeGreaterThan(40);
  expect(result.commits).toBe(commits);
  for (let i = 1; i < result.samples.length; i++)
    expect(result.samples[i]).toBeGreaterThanOrEqual(result.samples[i - 1]);
  const sorted = result.costs.slice().sort((a, b) => a - b);
  await test.info().attach("balance-animation-profile", {
    body: JSON.stringify(
      {
        visibleUpdates: result.samples.length,
        reactCommitsDuringAnimation: result.commits - commits,
        callbackP95Ms: sorted[Math.floor(sorted.length * 0.95)],
        callbackMaxMs: sorted.at(-1),
      },
      null,
      2,
    ),
    contentType: "application/json",
  });
  // A generous budget catches accidental expensive work in the frame callback.
  expect(sorted[Math.floor(sorted.length * 0.95)]).toBeLessThan(4);

  const expectQuiet = async () => {
    await page.waitForTimeout(100);
    const first = await balance.textContent();
    const calls = await page.evaluate(
      () => (window as any).balanceFrameCosts.length,
    );
    await page.waitForTimeout(350);
    expect(await balance.textContent()).toBe(first);
    expect(
      await page.evaluate(() => (window as any).balanceFrameCosts.length),
    ).toBe(calls);
  };
  const expectMoving = async () => {
    const first = await balance.textContent();
    await expect.poll(() => balance.textContent()).not.toBe(first);
  };
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expectQuiet();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expectMoving();
  await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
  await expectQuiet();
  await page.evaluate(() => scrollTo(0, 0));
  await expectMoving();
  await page.getByRole("button", { name: "Hide", exact: true }).click();
  await expect(balance).toHaveText("••••••");
  await expectQuiet();
  await page.getByRole("button", { name: "Show", exact: true }).click();
  await expectMoving();
  await page.getByRole("button", { name: "Toggle yield" }).click();
  // Without a rate the estimate drops to its principal: the figure rolls there in 0.8 s, then
  // holds still.
  await page.waitForTimeout(900);
  await expectQuiet();
});

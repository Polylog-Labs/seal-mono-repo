import {
  devices,
  expect,
  test,
  type Locator,
  type Page,
} from "./fixtures/test";
import { fundedAccount } from "./fixtures/phone-reviews";
import { navigateMobile } from "./mobile-navigation";
import mock from "../test-support/fork-deployment.ts";
import { installPool } from "./fixtures/seal-pool";
import { mockAppleBridge } from "./fixtures/apple-bridge";
import {
  accountDock,
  accountSignup,
  lockAccount,
  lockedAccount,
  shot,
  unlockAccount,
} from "./fixtures/account-setup";
import { FIXTURE_PASSWORD } from "./fixtures/account-access";

test.beforeEach(async ({ page }, info) => {
  if (info.project.name === "Safari") return;
  await mockAppleBridge(page);
});

test("the first frame reserves the welcome art while it decodes", async ({
  page,
}, info) => {
  let complete!: () => void;
  const delayed = new Promise<void>((resolve) => {
    complete = resolve;
  });
  await page.route("**/illustrations/seal-privacy.webp", async (route) => {
    await delayed;
    await route.continue();
  });
  const loaded = installPool(page, mock);
  const start = accountSignup(page);
  const art = page.locator(".signup-brand img");
  const layout = async () =>
    Promise.all([
      page.locator(".account-signup").boundingBox(),
      art.boundingBox(),
      start.boundingBox(),
      page.locator(".signup-restore").boundingBox(),
    ]);
  let first;
  try {
    await expect(start).toBeVisible();
    if (info.project.name !== "Safari")
      await expect(page.locator("html")).toHaveAttribute(
        "data-first-frame",
        "1",
      );
    await page.evaluate(() => document.fonts.ready.then(() => {}));
    await expect(art).toHaveJSProperty("naturalWidth", 0);
    first = await layout();
  } finally {
    complete();
    await loaded;
  }
  await art.evaluate((img: HTMLImageElement) => img.decode());
  expect(await layout()).toEqual(first);
});

test(
  "landscape welcome keeps account actions in reach with Larger Text",
  { tag: "@phone" },
  async ({ page }) => {
    await installPool(page, mock);
    await page.locator(".system-text-size").evaluate((probe) => {
      (probe as HTMLElement).style.fontSize = "53px";
    });
    await expect(page.locator("html")).toHaveAttribute("data-text-size", /.*/);
    for (const [width, height] of [
      [844, 390],
      [568, 320],
    ]) {
      await page.setViewportSize({ width, height });
      await expect(accountSignup(page)).toBeInViewport({ ratio: 1 });
      await expect(page.locator(".signup-restore")).toBeInViewport({
        ratio: 1,
      });
      await expect(page.locator(".signup-sandbox")).toBeInViewport({
        ratio: 1,
      });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);
    }
  },
);

test("first visit offers signup and recovery without requiring biometrics", async ({
  page,
}, info) => {
  await installPool(page, mock);
  const card = page.locator(".account-signup");
  const start = accountSignup(page);
  await expect(start).toHaveAccessibleName("Create account");
  await expect(start).toBeInViewport({ ratio: 1 });
  await expect(
    card.getByRole("button", { name: "Restore account" }),
  ).toBeVisible();
  await expect(page.locator(".signup-wave")).toHaveCount(1);
  await expect(page.locator(".mac-sidebar, .topnav, .mobile-tabs")).toHaveCount(
    0,
  );
  const initial = page.viewportSize()!;
  for (const width of info.project.name === "macOS"
    ? [initial.width, 800, 380]
    : [initial.width]) {
    await page.setViewportSize({ width, height: initial.height });
    await expect(start).toBeInViewport({ ratio: 1 });
    await expect(
      card.getByRole("button", { name: "Try sandbox mode" }),
    ).toBeInViewport({ ratio: 1 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  }
  await page.setViewportSize(initial);
  await expect(page.locator(".overview-assets, .activity-panel")).toHaveCount(
    0,
  );
  await shot(page, info.project.name + "-Welcome");
  if (info.project.name !== "Safari") {
    const current = page.url();
    for (const [label, path] of [
      ["Privacy policy", "privacy"],
      ["Terms of service", "tos"],
    ]) {
      await card.getByRole("link", { name: label }).click();
      await expect(page.locator("html")).toHaveAttribute(
        "data-external",
        "https://sealpool.app/" + path,
      );
      expect(page.url()).toBe(current);
    }
  }
  await start.click();
  const dock = accountDock(page);
  await expect(
    dock.getByRole("heading", { name: "Create your account" }),
  ).toBeVisible();
  if (info.project.name === "iPhone") {
    await expect(
      dock.getByRole("heading", { name: "Create a six-digit PIN" }),
    ).toBeVisible();
    await expect(dock.locator(".pin-keys button")).toHaveCount(11);
  } else if (info.project.name !== "Safari") {
    await expect(dock).toContainText("a password just for SEAL");
    await expect(
      dock.getByLabel("Device password", { exact: true }),
    ).toBeVisible();
    await expect(dock).not.toContainText("Face ID");
  }
  await shot(page, info.project.name + "-Create");
});

test(
  "the advanced recovery control conceals the words and keeps validation visible",
  { tag: "@mac" },
  async ({ page }) => {
    await installPool(page, mock);
    await accountSignup(page).click();
    const dock = accountDock(page);
    const advanced = dock.getByRole("button", {
      name: "Advanced: use my own recovery words",
    });
    await expect(advanced).toHaveAttribute("aria-expanded", "false");
    expect((await advanced.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await advanced.click();
    const words = dock.getByLabel("24 recovery words (BIP39), in order");
    await words.fill("incomplete");
    const error = dock.locator(".own-recovery-words .form-error");
    await expect(error).toBeVisible();
    await advanced.click();
    await expect(words).toBeHidden();
    await expect(error).toBeVisible();
    await advanced.press("Enter");
    await expect(advanced).toHaveAttribute("aria-expanded", "true");
    await expect(words).toHaveValue("incomplete");
    await words.clear();
    await expect(error).toBeHidden();
    await advanced.click();
    await expect(words).toBeHidden();
  },
);

test(
  "startup works before the optional relayer answers",
  { tag: "@app" },
  async ({ page }, info) => {
    // Keep discovery pending independently of network timeouts or runner load.
    // No public request should go out, even on a slow test host.
    await page.addInitScript(() => {
      const fetch = window.fetch.bind(window);
      window.fetch = async (input, options) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith("/relay/info")) {
          document.documentElement.dataset.relayer = "waiting";
          await new Promise<void>((resolve) =>
            window.addEventListener("release-discovery", () => resolve(), {
              once: true,
            }),
          );
          return new Response("Unavailable", { status: 503 });
        }
        return fetch(input, options);
      };
    });
    await installPool(page, {
      ...mock,
      relayerDiscoverKey: true,
      relayerSubmissionKey: undefined,
    });
    await expect(page.locator("html")).toHaveAttribute(
      "data-relayer",
      "waiting",
    );
    await accountSignup(page).click();
    const dock = accountDock(page);
    await expect(dock).toBeVisible();
    await page.evaluate(() =>
      window.dispatchEvent(new Event("release-discovery")),
    );
    if (info.project.name === "iPhone")
      await expect(dock.locator(".pin-keys button").first()).toBeEnabled();
    else
      await expect(
        dock.getByLabel("Device password", { exact: true }),
      ).toBeEditable();
  },
);

test("network picker only offers usable destinations and can return from the demo", async ({
  page,
}, info) => {
  await page.context().route(
    (url) => url.protocol === "https:",
    (route) => route.abort(),
  );
  await installPool(page, mock);
  const network = (name: string) =>
    page.getByRole("button", { name: "Network: " + name, exact: true });
  const options = page.getByRole("menuitemradio");
  const balance = page.getByTestId("private-balance");
  await page.getByRole("button", { name: "Try sandbox mode" }).click();
  await expect(network("Sandbox")).toBeVisible();
  await expect(balance).toContainText("$31,415.92");
  if (info.project.name === "macOS") {
    await expect(
      network("Sandbox").locator(".network-logo-sandbox"),
    ).toBeVisible();
    await expect(page.locator(".environment-mode-pill")).toHaveCount(0);
  }
  await expect(balance.locator(".micro-digits")).toHaveText(/^\d{6}$/);
  await shot(page, info.project.name + "-Demo");
  await expect(network("Sandbox")).not.toHaveAttribute("aria-controls");
  await network("Sandbox").click();
  await expect(page.locator(".network-tag")).toHaveAttribute(
    "aria-controls",
    "network-menu",
  );
  await expect(page.locator("#network-menu")).toBeVisible();
  await expect(options).toHaveCount(2);
  await expect(options.first()).toContainText("Sandbox");
  await expect(options.last()).toContainText("Sepolia");
  await expect(options.first()).toHaveAttribute("aria-checked", "true");
  await expect(options.last()).toHaveAttribute("aria-checked", "false");
  await shot(page, info.project.name + "-Networks");
  if (info.project.name !== "macOS") {
    const picker = page.getByRole("dialog", { name: "Network", exact: true });
    await expect(picker).toBeVisible();
    await expect(network("Sandbox")).toBeHidden();
    await picker.getByRole("button", { name: "Back" }).click();
    await expect(balance).toBeVisible();
    await network("Sandbox").click();
    await expect(options.first()).toHaveAttribute("aria-checked", "true");
  }
  await options.last().click();
  await expect(network("Sepolia")).toHaveCount(0);
  await expect(accountSignup(page)).toBeVisible();
  await expect(page.getByText(/\$31,415/)).toHaveCount(0);
});

test("the phone gear and network open pages with Back to Overview @phone", async ({
  page,
}, info) => {
  await installPool(page, mock);
  await page.getByRole("button", { name: "Try sandbox mode" }).click();
  const banner = page.getByRole("banner");
  const gear = banner.getByRole("button", { name: "Settings", exact: true });
  const network = banner.getByRole("button", { name: "Network: Sandbox" });
  const back = page.getByRole("button", { name: "Back", exact: true });
  const balance = page.getByTestId("private-balance");
  const language = page.getByRole("combobox", { name: "Language" });
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(balance).toBeVisible();
    await expect(network).toBeInViewport({ ratio: 1 });
    if (width >= 360)
      await expect(network.locator(".network-name")).toBeVisible();
    await gear.click();
    await expect(page.locator(".nav-menu-panel")).toBeHidden();
    await expect(language).toBeInViewport({ ratio: 1 });
    await expect(language).toHaveValue(
      info.project.name === "iPhone" ? "system" : "en",
    );
    await shot(page, info.project.name + "-PhoneSettings-" + width);
    await banner.getByRole("button", { name: /^Notifications/ }).click();
    const notifications = page.getByRole("dialog", { name: "Notifications" });
    await expect(notifications).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    await back.click();
    await expect(balance).toBeVisible();
    await navigateMobile(page, "Activity");
    await expect(page.locator(".topnav-title")).toHaveText("Activity");
    await network.click();
    await expect(
      page.getByRole("menuitemradio", { checked: true }),
    ).toContainText("Demo funds");
    await expect(back).toBeInViewport({ ratio: 1 });
    await back.click();
    await expect(balance).toBeVisible();
    await expect(network).toBeVisible();
  }
});

test("Automatic follows the iPhone language until a manual choice, including across launches @ios", async ({
  page,
}) => {
  await page.addInitScript(() => {
    window.__SEAL_IOS_LANGUAGE__ =
      sessionStorage.getItem("test-locale") ?? "es";
  });
  await installPool(page, mock);
  const html = page.locator("html");
  const picker = page.locator(".settings-language select");
  const saved = () =>
    page.evaluate(() => localStorage.getItem("seal:language"));
  await expect(html).toHaveAttribute("lang", "es");
  await page.getByRole("button", { name: "Probar el modo sandbox" }).click();
  await page
    .getByRole("banner")
    .getByRole("button", { name: "Ajustes", exact: true })
    .click();
  await expect(picker).toHaveValue("system");
  await expect(picker.locator("option:checked")).toHaveText(
    "Automático (Español)",
  );
  expect(await saved()).toBeNull();
  // Explicitly selecting the same language must still change the preference.
  await picker.selectOption("es");
  await expect(picker).toHaveValue("es");
  expect(await saved()).toBe("es");
  await page.evaluate(() => sessionStorage.setItem("test-locale", "zh-Hans"));
  await page.reload();
  await expect(html).toHaveAttribute("lang", "es");
  await expect(picker).toHaveValue("es");
  await picker.selectOption("system");
  await expect(html).toHaveAttribute("lang", "zh-CN");
  expect(await saved()).toBeNull();
  await page.evaluate(() => sessionStorage.setItem("test-locale", "pt-BR"));
  await page.reload();
  await expect(html).toHaveAttribute("lang", "pt-BR");
  await expect(picker).toHaveValue("system");
  await page.evaluate(() =>
    sessionStorage.setItem("test-locale", "unsupported"),
  );
  await page.reload();
  await expect(picker).toHaveValue("system");
  await expect(html).toHaveAttribute("lang", "en");
  // A failed download must leave both the displayed language and saved choice intact.
  await page.route("**/i18n/locales/tr/**", (route) => route.abort());
  await picker.selectOption("tr");
  await expect(
    page.getByText("Couldn’t load that language. Try again."),
  ).toBeVisible();
  await expect(picker).toHaveValue("system");
  expect(await saved()).toBeNull();
});

function pullGesture(card: Locator) {
  return (...steps: (number | "start" | "end" | "cancel")[]) =>
    card.evaluate((element, steps) => {
      for (const step of steps) {
        const move = typeof step === "number";
        const event = new Event(move ? "touchmove" : "touch" + step, {
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(event, "touches", {
          value:
            move || step === "start"
              ? [{ clientX: 100, clientY: 100 + (move ? step : 0) }]
              : [],
        });
        element.dispatchEvent(event);
      }
    }, steps);
}

test("every page stretches past its bottom edge and respects Reduce Motion @phone", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await installPool(page, mock);
  await page
    .getByRole("button", { name: "Try sandbox mode", exact: true })
    .click();
  const main = page.locator("#main-content");
  await expect(main.getByTestId("asset-USDT")).toBeVisible();
  await page.evaluate(() =>
    window.scrollTo(0, document.documentElement.scrollHeight),
  );
  await expect
    .poll(() => page.evaluate(() => window.scrollY))
    .toBeGreaterThan(0);
  const drag = pullGesture(main);
  const stretches = async () => {
    await page.evaluate(() =>
      window.scrollTo(0, document.documentElement.scrollHeight),
    );
    const state = () =>
      main.evaluate((el) => ({
        top: el.getBoundingClientRect().top,
        scroll: window.scrollY,
      }));
    const before = await state();
    await drag("start", -100);
    const after = await state();
    await drag(-200);
    const further = await state();
    // It follows at about half the finger's speed, then resists more. The scroll stays put.
    expect(before.top - after.top).toBeGreaterThan(35);
    expect(before.top - after.top).toBeLessThan(60);
    expect(after.top - further.top).toBeGreaterThan(20);
    expect(after.top - further.top).toBeLessThan(before.top - after.top);
    expect(further.scroll).toBe(before.scroll);
    await drag("end");
    await expect(main).toHaveCSS("translate", "none");
    await expect(page.locator("html")).not.toHaveAttribute("data-pull");
  };
  await stretches();
  for (const name of ["Activity", "Transfers", "Settings"]) {
    await navigateMobile(page, name);
    await expect(main).toHaveAttribute("aria-busy", "false");
    // A page still filling in moves its end: measure once it has settled.
    await expect(stretches).toPass({ timeout: 15_000 });
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  await drag("start", -100);
  await expect(main).toHaveCSS("translate", "none");
  await drag("end");
});

test(
  "scrolling up dismisses the seal without cancelling a slow sync",
  { tag: "@phone" },
  async ({ page }) => {
    const pool = await fundedAccount(page);
    const html = page.locator("html");
    const ring = page.locator(".pull-refresh");
    const gesture = pullGesture(page.locator(".overview-top > .balance-card"));
    const refresh = page.getByRole("button", {
      name: "Refresh balances",
      exact: true,
    });
    await expect(refresh).toBeEnabled();
    pool.hold();
    try {
      await gesture("start", 246, "end");
      await expect(ring).toHaveClass(/is-syncing/);
      await expect(refresh).toBeDisabled();
      await gesture("start", -24, "end");
      await expect(ring).toBeHidden({ timeout: 2000 });
      await expect(html).not.toHaveAttribute("data-pull");
      // Another pull while the request is still in flight can't restart the indicator.
      await gesture("start", 280, "end");
      await expect(ring).toBeHidden();
      await expect(refresh).toBeDisabled();
    } finally {
      pool.release();
    }
    await expect(refresh).toBeEnabled();
    await expect(page.getByTestId("private-balance")).toHaveText(/^\$25\.00/);
  },
);

test("the seal ring gives fourteen stronger bumps while advancing and one full impact", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installPool(page, mock);
  await page
    .getByRole("button", { name: "Try sandbox mode", exact: true })
    .click();
  const card = page.locator(".overview-top > .balance-card");
  await expect(card.locator(".micro-digits")).toHaveText(/^\d{6}$/);
  const html = page.locator("html");
  const ring = page.locator(".pull-refresh");
  await page.evaluate(() => {
    Object.defineProperty(navigator, "vibrate", {
      configurable: true,
      value: () => {
        const state = document.documentElement.dataset;
        state.vibrations = String(Number(state.vibrations ?? 0) + 1);
        return true;
      },
    });
  });
  const gesture = pullGesture(card);
  const ios = info.project.name === "iPhone";
  const browser = info.project.name === "Safari";
  await gesture("start", 28, "cancel");
  await gesture("start", 28);
  await expect(html).not.toHaveAttribute("data-impacts");
  // The first 28px are still quiet. Then the ring ticks every 1/16 turn.
  const halfway = "0.24,0.29,0.34,0.39,0.44,0.48,0.52";
  await gesture(29, 44, 58, 73, 87, 102, 116);
  if (ios) await expect(html).toHaveAttribute("data-impacts", halfway);
  // A resting finger, easing back and crossing the same detent stay silent.
  await gesture(116, 116, 90, 118, 116);
  if (ios) await expect(html).toHaveAttribute("data-impacts", halfway);
  await gesture(131, 145, 160, 174, 189, 203, 218, 231);
  await expect(ring).toBeVisible();
  await expect(ring).not.toHaveClass(/is-ready/);
  const bumps = halfway + ",0.56,0.6,0.64,0.68,0.72,0.76,0.8";
  if (ios) await expect(html).toHaveAttribute("data-impacts", bumps);
  await expect(html).not.toHaveAttribute("data-vibrations");
  await gesture(232);
  await expect(ring).toHaveClass(/is-ready/);
  const feedback = async (count: number) => {
    if (ios)
      await expect(html).toHaveAttribute(
        "data-impacts",
        bumps + ",1".repeat(count),
      );
    else await expect(html).not.toHaveAttribute("data-impacts");
    if (browser)
      await expect(html).toHaveAttribute("data-vibrations", String(count));
    else await expect(html).not.toHaveAttribute("data-vibrations");
  };
  await feedback(1);
  // A fast flick skips intermediate bumps. An unavailable Taptic Engine
  // must never prevent a refresh.
  await gesture(272, 210, 250, "end");
  await expect(ring).toHaveClass(/is-syncing/);
  await gesture("start", 290, "end");
  await expect(html).not.toHaveAttribute("data-pull");
  await feedback(1);
  await page.evaluate(() => {
    document.documentElement.dataset.noHaptics = "1";
  });
  await gesture("start", 280, "end");
  await expect(ring).toHaveClass(/is-syncing/);
  await feedback(2);
  await expect(html).not.toHaveAttribute("data-pull");
});

test("a first visit can try a demo without a wallet or network access", async ({
  page,
}) => {
  await page.context().route(
    (url) => url.protocol === "https:",
    (route) => route.abort(),
  );
  await installPool(page, mock);
  const demo = page.getByRole("button", {
    name: "Try sandbox mode",
    exact: true,
  });
  await expect(demo).toHaveAccessibleDescription(/demo funds/);
  await demo.click();
  const balance = page.getByTestId("private-balance");
  await expect(balance).toHaveRole("group");
  await expect(balance).toHaveAccessibleName(
    /^Your example balance \$31,\d{3}\.\d{2}$/,
  );
  await expect(balance).toContainText("$31,415.92");
  const fraction = balance.locator(".micro-digits");
  await expect(fraction).toHaveAttribute("aria-hidden", "true");
  await expect(fraction).toHaveText(/^\d{6}$/);
  const initial = await fraction.textContent();
  await expect(fraction).not.toHaveText(initial!);
  await expect(balance).toContainText("$31,415.92");
  expect(await balance.ariaSnapshot()).toMatch(
    /^- group "Your example balance \$31,\d{3}\.\d{2}"$/,
  );
  await expect(page.locator(".balance-card .card-top")).toContainText(
    "3 assets · Sandbox",
  );
  await page.getByRole("button", { name: "Hide balance" }).click();
  await expect(balance).toHaveAccessibleName("Balance hidden");
  await expect(balance).toHaveText("••••••");
  await expect(fraction).toHaveCount(0);
  expect(await balance.ariaSnapshot()).not.toMatch(/[0-9$•]/);
  await page.getByRole("button", { name: "Show balance" }).click();
  await expect(balance).toHaveAccessibleName(
    /^Your example balance \$31,\d{3}\.\d{2}$/,
  );
  await expect(balance).toHaveText(/^\$31,\d{3}\.\d{8}$/);
  await expect(page.locator(".overview-assets")).toBeVisible();
  await expect(demo).toHaveCount(0);
  await page.goBack();
  await expect(demo).toBeVisible();
  await expect(accountSignup(page)).toBeVisible();
  await expect(page.getByText(/\$31,415/)).toHaveCount(0);
});

test(
  "Larger Text reflows activity and fees without reopening the wallet",
  { tag: "@phone" },
  async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 667 });
    await installPool(page, mock);
    await page
      .getByRole("button", { name: "Try sandbox mode", exact: true })
      .click();
    await navigateMobile(page, "Activity");
    const row = page.locator(".account-activity-list .activity-row").first();
    const stacked = () =>
      row.evaluate((item) => {
        const description = item.querySelector(".activity-description")!;
        const amount = item.querySelector(".activity-amount")!;
        return (
          amount.getBoundingClientRect().top >=
          description.getBoundingClientRect().bottom
        );
      });
    await expect(row).toBeVisible();
    expect(await stacked()).toBe(false);

    // Playwright's desktop WebKit has no iOS Settings app. Change the
    // measured system font while the page is open, as Dynamic Type does.
    const size = (points: number) =>
      page.locator(".system-text-size").evaluate((probe, value) => {
        (probe as HTMLElement).style.fontSize = value + "px";
      }, points);
    const readingSize = () =>
      page.evaluate(() =>
        document.documentElement.style.getPropertyValue("--reading-size"),
      );
    await size(23);
    await expect.poll(readingSize).toBe("135%");
    await size(53);
    await expect.poll(readingSize).toBe("200%");
    await expect.poll(stacked).toBe(true);
    await expect(row.locator(".activity-description span").first()).toHaveCSS(
      "white-space",
      "normal",
    );
    await expect(page.locator(".mobile-tabs")).toBeInViewport({ ratio: 1 });
    await size(17);
    await expect.poll(readingSize).toBe("");
    await expect.poll(stacked).toBe(false);
    await expect(page.locator(".mobile-tabs .active")).toHaveAccessibleName(
      "Activity",
    );

    await navigateMobile(page, "Settings");
    const fee = page.locator(".protocol-fees-summary > div").first();
    await expect(fee).toBeVisible();
    await size(53);
    await expect.poll(readingSize).toBe("200%");
    const name = (await fee.locator("dt").boundingBox())!;
    const value = (await fee.locator("dd").boundingBox())!;
    expect(value.y).toBeGreaterThanOrEqual(name.y + name.height);
    expect(value.x).toBeCloseTo(name.x);
  },
);

test(
  "the pool total fits in its card down to a narrow phone",
  { tag: "@phone" },
  async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 667 });
    await installPool(page, mock);
    await page
      .getByRole("button", { name: "Try sandbox mode", exact: true })
      .click();
    await navigateMobile(page, "Pool");
    const total = page.getByTestId("pool-balance");
    await expect(total).toHaveText(/^\$[\d,]+\.\d{8}$/);
    await expect(total).toBeInViewport({ ratio: 1 });
    expect(
      await total.evaluate(
        (element) => element.scrollWidth - element.clientWidth,
      ),
    ).toBeLessThanOrEqual(1);
  },
);

test("the account name and full address have separate tap targets and copy works offline", async ({
  page,
}, info) => {
  if (info.project.name !== "macOS")
    await page.setViewportSize({ width: 320, height: 667 });
  await fundedAccount(page);
  const card = page.locator(".balance-card");
  const trigger = card.locator(".account-switcher-trigger");
  const copy = card.getByRole("button", { name: "Copy address", exact: true });
  const address = card.locator(".account-switcher-address span[title]");
  await expect(address).toBeVisible();
  const full = await address.getAttribute("title");
  expect(full).toMatch(/^SEAL_/);
  const min = info.project.name === "macOS" ? 24 : 44;
  for (const button of [trigger, copy]) {
    const rect = (await button.boundingBox())!;
    expect(rect.height).toBeGreaterThanOrEqual(min);
    expect(rect.width).toBeGreaterThanOrEqual(min);
    expect(
      await button.evaluate((node) => {
        const { left, top, bottom, width } = node.getBoundingClientRect();
        return [top + 2, bottom - 2].every((y) =>
          node.contains(document.elementFromPoint(left + width / 2, y)),
        );
      }),
    ).toBe(true);
  }
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text: string) => {
          document.body.dataset.copied = text;
        },
      },
    });
  });
  await address.click();
  await expect(
    card.getByRole("status").filter({ hasText: "Address copied" }),
  ).toHaveCount(1);
  expect(await page.evaluate(() => document.body.dataset.copied)).toBe(full);
  await expect(trigger).toHaveAttribute("aria-expanded", "false");

  // A failed copy must never leave the user trying to copy a shortened address.
  await page.evaluate(() => {
    navigator.clipboard.writeText = async () => {
      throw new Error("Clipboard disabled");
    };
    document.execCommand = () => false;
  });
  await address.click();
  const manual = card.locator(".copy-manual");
  await expect(manual).toBeFocused();
  await expect(manual).toHaveValue(full!);
  expect(
    await manual.evaluate(
      (field: HTMLTextAreaElement) =>
        field.selectionStart === 0 && field.selectionEnd === field.value.length,
    ),
  ).toBe(true);
  await trigger.click();
  await expect(
    page.getByRole("dialog", { name: "Accounts on this device" }),
  ).toBeVisible();
});

// The small status labels use translucent backgrounds. Measure their actual colors
// over the panel, including the tint, in the same WebKit that renders the app.
async function expectReadable(labels: Locator) {
  await expect(labels.first()).toBeVisible();
  const results = await labels.evaluateAll((nodes) => {
    const ctx = document.createElement("canvas").getContext("2d")!;
    const paint = (color: string) => {
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
    };
    const luminance = () => {
      const channels = Array.from(
        ctx.getImageData(0, 0, 1, 1).data,
        (v) => v / 255,
      );
      const [r, g, b] = channels.map((v) =>
        v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4,
      );
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    return nodes.map((node) => {
      const backgrounds = [];
      for (
        let layer: Element | null = node;
        layer;
        layer = layer.parentElement
      ) {
        backgrounds.push(getComputedStyle(layer).backgroundColor);
      }
      paint("white");
      backgrounds.reverse().forEach(paint);
      const bg = luminance();
      paint(getComputedStyle(node).color);
      const fg = luminance();
      return {
        name: node.className,
        ratio: (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05),
      };
    });
  });
  for (const { name, ratio } of results)
    expect.soft(ratio, name).toBeGreaterThanOrEqual(4.5);
}

test("payment and yield labels are readable in both appearances", async ({
  page,
}, info) => {
  await page.context().route(
    (url) => url.protocol === "https:",
    (route) => route.abort(),
  );
  await installPool(page, mock);
  await page
    .getByRole("button", { name: "Try sandbox mode", exact: true })
    .click();
  await expect(page.getByTestId("private-balance")).toContainText("$31,415.92");
  const mac = info.project.name === "macOS";
  if (mac) {
    const sidebar = page.locator(".mac-sidebar");
    await expectReadable(sidebar.locator(".nav-item.active"));
    await expectReadable(page.locator(".asset-table-earning"));
    await sidebar.getByRole("button", { name: "Shielded transfers" }).click();
  } else {
    await navigateMobile(page, "Transfers");
  }
  const max = page.locator(".transfers-page button.shield-max").first();
  await expect(max).toBeVisible();
  if (!mac)
    expect.soft((await max.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  const statuses = page.locator(".transfer-status");
  await expect(statuses.filter({ hasText: "Ready to claim" })).toBeVisible();
  for (const colorScheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator("html")).toHaveAttribute(
      "data-theme",
      colorScheme === "dark" ? "blue" : "light",
    );
    await expectReadable(statuses);
  }
});

test("Settings switches between a funded account and the separate sandbox", async ({
  page,
}, info) => {
  const mac = info.project.name === "macOS";
  const go = async (label: string) => {
    if (mac)
      await page
        .locator(".mac-sidebar")
        .getByRole("button", { name: label, exact: true })
        .click();
    else await navigateMobile(page, label);
  };
  const amount = page.getByTestId("private-balance");
  const actions = page.getByRole("navigation", { name: "Account actions" });
  const positions = page.locator(".overview-assets");
  const refresh = positions.getByRole("button", { name: "Refresh balances" });
  const layout = async () => {
    await expect(actions).toBeVisible({ visible: !mac });
    await expect(
      positions.getByRole("heading", { name: "Your assets" }),
    ).toBeVisible();
    await expect(positions.locator(".position-refresh")).toHaveCount(
      mac ? 1 : 0,
    );
    if (mac) await expect(refresh).toBeVisible();
    else await expect(refresh).toHaveCSS("pointer-events", "none");
    await expect(page.locator(".overview-top > .peace-card")).toBeHidden();
    return actions.locator("button").allTextContents();
  };
  await fundedAccount(page);
  await expect(amount).toContainText("$25.00");
  const live = await layout();
  expect(live).toEqual(
    mac ? [] : ["Shield", "Swap", "Send", "Receive", "Unshield"],
  );
  if (!mac) {
    const banner = page.getByRole("banner");
    const network = banner.getByRole("button", { name: "Network: Sepolia" });
    await expect(network.locator(".network-name")).toBeVisible();
    await network.click();
    await expect(
      page.getByRole("menuitemradio", { checked: true }),
    ).toContainText("Sepolia");
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(amount).toContainText("$25.00");
    await banner.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(
      page.getByRole("combobox", { name: "Language" }),
    ).toBeVisible();
    await banner.getByRole("button", { name: "Back", exact: true }).click();
    await expect(amount).toContainText("$25.00");
  }
  await go("Settings");
  const start = page.getByRole("button", { name: "Try sandbox", exact: true });
  await expect(start).toHaveAccessibleDescription(/demo funds/);
  await shot(page, info.project.name + "-TryDemo");
  await start.click();
  await expect(amount).toContainText("$31,415.92");
  await expect(
    page.getByRole("heading", { name: "Demo account", exact: true }),
  ).toBeVisible();
  expect(await layout()).toEqual(live);
  await expect(refresh).toBeEnabled();
  const rows = positions.locator("tbody tr");
  const before = await rows.count();
  expect(before).toBeGreaterThan(0);
  if (mac) await refresh.click();
  else
    await pullGesture(page.locator(".overview-top > .balance-card"))(
      "start",
      246,
      "end",
    );
  await expect(refresh).toHaveAttribute("aria-busy", "true");
  // The demo has local balances. A rates refresh keeps the amount and rows in place.
  expect(await amount.isVisible()).toBe(true);
  expect(await rows.count()).toBe(before);
  await expect(refresh).toBeEnabled();
  await expect(amount).toContainText("$31,415.92");
  if (mac) await go("Shielded transfers");
  else await actions.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.locator(".transfers-page")).toBeVisible();
  const methods = page.getByRole("group", { name: "Submit with" });
  const relay = methods.getByRole("radio", { name: /ZK Intent Service.*Demo/ });
  await expect(relay).toBeChecked();
  await shot(page, info.project.name + "-DemoSend");
  const wallet = methods.getByRole("radio", { name: /Wallet/ });
  if (!mac) {
    const options = methods.locator(".submission-options");
    await options.scrollIntoViewIfNeeded();
    const labels = await options
      .locator("label")
      .evaluateAll((rows) =>
        rows.map((element) => element.getBoundingClientRect().toJSON()),
      );
    const x = labels[0].x + labels[0].width / 2;
    const y = (labels[0].bottom + labels[1].top) / 2;
    expect(
      await options.evaluate(
        (options, { x, y }) => document.elementFromPoint(x, y) === options,
        { x, y },
      ),
    ).toBe(true);
    await page.touchscreen.tap(x, y);
    await expect(relay).toBeChecked();
    await expect(wallet).not.toBeFocused();
    await relay.focus();
    await page.keyboard.press("ArrowDown");
    await expect(wallet).toBeChecked();
  } else await wallet.check();
  await expect(wallet).toBeChecked();
  await expect(page.locator(".transfers-page")).toContainText(
    "Demo funds only.",
  );
  await go("Settings");
  const back = page.getByRole("button", {
    name: "Switch to Sepolia",
    exact: true,
  });
  await expect(back).toHaveAccessibleDescription(/No real funds/);
  await shot(page, info.project.name + "-LeaveDemo");
  const reset = page.getByRole("button", { name: "Start empty", exact: true });
  await reset.click();
  await back.click();
  await expect(
    page.getByRole("button", { name: "Network: Sepolia", exact: true }),
  ).toBeVisible();
  await expect(amount).toContainText("$25.00");
  await expect(page.locator(".sandbox-shell")).toHaveCount(0);
  await go("Settings");
  await start.click();
  await expect(amount).toHaveText("$0.00000000");
  await expect(
    page.getByRole("button", { name: "Network: Sandbox", exact: true }),
  ).toBeVisible();
});

test("a synced Aave balance grows below a cent while a saved balance waits", async ({
  page,
}, info) => {
  const pool = await fundedAccount(page, { aaveAprBps: 500 });
  const amount = page.getByTestId("private-balance");
  const digits = amount.locator(".micro-digits");
  const grows = async () => {
    await expect(amount).toHaveText(/^\$25\.00\d{6}$/);
    const value = async () => Number(await digits.textContent());
    await expect.poll(value).toBeGreaterThan(await value());
  };
  await grows();
  await shot(page, info.project.name + "-Earning");
  if (info.project.name === "Safari") return;
  pool.hold();
  try {
    await page.reload();
    await unlockAccount(page, FIXTURE_PASSWORD);
    await expect(page.getByTestId("balance-sync")).toBeVisible();
    await expect(amount).toHaveText("$25.00000000");
    await expect(digits).toHaveText("000000");
    await expect(
      amount.locator("[data-wheel]:not([data-wheel=rest])"),
    ).toHaveCount(0);
  } finally {
    pool.release();
  }
  await expect(page.getByTestId("balance-sync")).toHaveCount(0);
  await grows();
});

test(
  "a funded iPhone account keeps its recovery warning during refresh",
  { tag: "@ios" },
  async ({ page }) => {
    const pool = await fundedAccount(page, { recoveryChecked: false });
    const reminder = page.locator(".main-column > .recovery-notice");
    await expect(reminder).toHaveAccessibleName("Protect your funds");
    await expect(reminder).toContainText("Back up your recovery words");
    pool.hold();
    try {
      await page.reload();
      await unlockAccount(page, FIXTURE_PASSWORD);
      await expect(page.getByTestId("balance-sync")).toBeVisible();
      await expect(page.getByTestId("private-balance")).toHaveText(
        "$25.00000000",
      );
      await expect(reminder).toHaveAttribute("role", "alert");
      await expect(
        reminder.getByRole("button", { name: "Back up" }),
      ).toBeEnabled();
    } finally {
      pool.release();
    }
    await expect(page.getByTestId("balance-sync")).toHaveCount(0);
    await expect(reminder).toBeVisible();
  },
);

test(
  "phone relaunch presents only the saved account and unlock controls",
  { tag: "@phone" },
  async ({ page }, info) => {
    await fundedAccount(page);
    await expect(page.getByTestId("private-balance")).toHaveText(
      "$25.00000000",
    );
    if (info.project.name === "Safari") await lockAccount(page);
    await page.reload();
    const locked = lockedAccount(page);
    await expect(locked).toBeVisible();
    if (info.project.name === "iPhone") {
      await expect(
        page.locator(".locked-account-card, .mobile-nav, .account-signup"),
      ).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Restore account", exact: true }),
      ).toBeVisible();
      await shot(page, "iPhone-LegacyPassword");
    } else {
      await expect(
        page.locator(".overview-assets, .activity-panel, .try-sandbox"),
      ).toHaveCount(0);
      await expect(
        locked.getByRole("button", { name: "Unlock", exact: true }),
      ).toBeInViewport({ ratio: 1 });
      await expect(page.locator(".quick-actions")).toHaveCount(0);
      await expect(locked).toHaveCSS("border-top-width", "0px");
      await expect(locked).toHaveCSS("box-shadow", "none");
      await shot(page, info.project.name + "-Locked");
    }
    await expect(
      locked.getByLabel("Device password", { exact: true }),
    ).toHaveAttribute("placeholder", "Your SEAL password");
  },
);

async function checkCollectionHelp(page: Page, native: boolean) {
  const help = page.getByRole("link", { name: "Learn more", exact: true });
  const url = "https://docs.sealpool.app/send-receive/#receive-and-use-funds";
  await expect(help).toHaveAttribute("href", url);
  await expect(help).toHaveAttribute("target", "_blank");
  if (page.viewportSize()!.width <= 760) {
    const bounds = await help.boundingBox();
    expect(bounds!.height).toBeGreaterThanOrEqual(44);
    expect(bounds!.width).toBeGreaterThanOrEqual(44);
  }
  if (!native) return;
  const toggle = page.getByRole("switch", {
    name: "Collect received payments automatically",
  });
  await expect(toggle).toBeChecked();
  await help.click();
  await expect(page.locator("html")).toHaveAttribute("data-external", url);
  await expect(toggle).toBeChecked();
}

test(
  "iPad toolbar and sidebar respect the system insets",
  { tag: "@ios" },
  async ({ page }) => {
    await page.setViewportSize({ width: 1032, height: 1376 });
    await fundedAccount(page);
    await page.addStyleTag({
      content:
        ":root { --safe-top: 32px !important; --safe-bottom: 21px !important; }",
    });
    for (const [width, height] of [
      [1032, 1376],
      [1376, 1032],
    ]) {
      await page.setViewportSize({ width, height });
      for (const selector of [
        ".mac-sidebar .brand",
        ".topnav-title",
        ".topnav .topbar-actions",
      ]) {
        const control = page.locator(selector);
        await expect(control).toBeVisible();
        expect(
          (await control.boundingBox())!.y,
          selector,
        ).toBeGreaterThanOrEqual(32);
      }
      const settings = await page
        .locator(".mac-sidebar > .mac-settings")
        .boundingBox();
      expect(settings!.y + settings!.height).toBeLessThanOrEqual(height - 21);
    }
  },
);

test("macOS overview", { tag: "@mac" }, async ({ page }, info) => {
  await fundedAccount(page);
  await expect(page.getByTestId("asset-USDC")).toBeVisible();
  const sidebar = page.locator(".mac-sidebar");
  await expect(sidebar).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-menu", "installed");
  // The system handles ⌘=. The shifted plus key reaches WebKit.
  await page.keyboard.press("Shift+Equal");
  await page.keyboard.press("Meta+Shift+Equal");
  await expect(page.locator("html")).toHaveAttribute("data-zoom-requests", "1");
  const menu = (action: string) =>
    page.evaluate(
      (id) =>
        window.dispatchEvent(new CustomEvent("mock-menu", { detail: id })),
      "seal-" + action,
    );
  await expect(page.locator(".quick-actions")).toBeHidden();
  await shot(page, info.project.name + "-Overview");
  await menu("settings");
  await expect(page.locator(".topnav-title")).toHaveText("Settings");
  await expect(
    page.getByRole("link", { name: "Privacy policy" }),
  ).toBeVisible();
  await shot(page, info.project.name + "-Settings");
  await checkCollectionHelp(page, true);
  await sidebar.getByRole("button", { name: "Swap" }).click();
  await expect(page.locator(".topnav-title")).toHaveText("Swap");
  await page.emulateMedia({ colorScheme: "dark" });
  await shot(page, info.project.name + "-Swap");
  await menu("overview");
  await expect(page.getByTestId("asset-USDC")).toBeVisible();
  for (const width of [1440, 1258, 1120, 1021, 960, 800, 540]) {
    await page.setViewportSize({ width, height: 780 });
    await expect(sidebar).toBeVisible({ visible: width >= 1021 });
    await expect(page.locator(".mobile-tabs")).toBeVisible({
      visible: width <= 760,
    });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
    await expect(page.locator(".quick-actions")).toBeVisible({
      visible: width <= 760,
    });
    if (width > 760) {
      const overview = page.locator(".overview-top");
      const card = overview.locator(".balance-card");
      expect((await card.boundingBox())!.width).toBe(
        (await overview.boundingBox())!.width,
      );
      await expect(overview.locator(".peace-card")).toBeHidden();
      await expect(
        page
          .getByRole("banner")
          .getByRole("button", { name: "Shield funds", exact: true }),
      ).toHaveCount(1);
    }
    await shot(page, info.project.name + "-Overview");
  }
  await page.setViewportSize({ width: 1280, height: 860 });
  await menu("lock");
  await expect(lockedAccount(page)).toBeVisible();
  await expect(page.locator(".balance-card")).toHaveCount(0);
  await expect(
    page.locator(".overview-assets, .activity-panel, .try-sandbox"),
  ).toHaveCount(0);
  await shot(page, info.project.name + "-Locked");
});

test(
  "macOS unlocks in one card that stays in place",
  { tag: "@mac" },
  async ({ page }, info) => {
    await fundedAccount(page);
    await page.evaluate(() => sessionStorage.setItem("wait-for-platform", "1"));
    await page.reload();
    const sidebar = page.locator(".mac-sidebar");
    const card = lockedAccount(page);
    const unlock = card.getByRole("button", { name: "Unlock", exact: true });
    const dock = accountDock(page);
    // A slow native bridge should never expose a desktop toolbar and then
    // push the whole page to the right as the sidebar appears.
    await expect(page.locator("html")).toHaveAttribute(
      "data-waiting-for-platform",
      "1",
    );
    await expect(page.locator(".boot-cover")).toBeVisible();
    await expect(page.locator("html")).not.toHaveAttribute(
      "data-first-frame",
      "1",
    );
    await expect(card).toBeHidden();
    await page.evaluate(() => window.dispatchEvent(new Event("mock-platform")));
    await expect(unlock).toBeVisible();
    await expect(sidebar).toBeVisible();
    await page.evaluate(() => document.fonts.ready.then(() => {}));
    for (const width of [1258, 1021, 1600, 1920]) {
      await page.setViewportSize({ width, height: 812 });
      await expect(unlock).toBeVisible();
      await expect(page.getByRole("button", { name: /^Unlock/ })).toHaveCount(
        1,
      );
      const box = async () => (await card.boundingBox())!;
      const before = await box();
      const main = (await page.locator("main").boundingBox())!;
      // Centred beside the sidebar, and above the middle of the page.
      expect(
        Math.abs(before.x + before.width / 2 - (main.x + main.width / 2)),
      ).toBeLessThanOrEqual(1);
      expect(before.width).toBe(440);
      expect(before.y + before.height / 2).toBeLessThan(
        main.y + main.height / 2,
      );
      const footer = page.locator("main > footer");
      expect((await footer.boundingBox())!.y).toBeGreaterThanOrEqual(
        before.y + before.height,
      );
      await expect(page.getByRole("link", { name: "Docs" })).toHaveCount(0);
      // Recovery opens beside the card, which keeps its size and height.
      await card.getByRole("button", { name: "Use recovery words" }).click();
      await expect(dock).toBeVisible();
      const beside = await box();
      expect(beside.y).toBe(before.y);
      expect(beside.height).toBe(before.height);
      expect((await dock.boundingBox())!.x).toBeGreaterThanOrEqual(
        beside.x + beside.width,
      );
      if (width === 1258) await shot(page, info.project.name + "-Unlock");
      await dock.locator(".close-modal").click();
      await expect(dock).toHaveCount(0);
      expect(await box()).toEqual(before);
    }
  },
);

async function fits(page: Page) {
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - innerWidth,
    ),
  ).toBeLessThanOrEqual(0);
  const header = await page.locator(".topnav").boundingBox();
  expect(header!.height).toBeLessThanOrEqual(65);
  expect(
    await page
      .locator(".topnav")
      .evaluate((header) => header.scrollWidth - header.clientWidth),
  ).toBeLessThanOrEqual(0);
  const nav = page.locator("nav.mobile-nav");
  await expect(nav).toBeVisible();
  expect(
    await nav.evaluate((el) => el.getBoundingClientRect().bottom),
  ).toBeLessThanOrEqual(page.viewportSize()!.height);
  const targets = page.locator(".mobile-tabs button, .quick-action");
  for (const { width, height, visible } of await targets.evaluateAll(
    (buttons) =>
      buttons.map((button) => {
        const { width, height, left, top } = button.getBoundingClientRect();
        return {
          width,
          height,
          visible: button.contains(
            document.elementFromPoint(left + width / 2, top + height / 2),
          ),
        };
      }),
  )) {
    expect(width).toBeGreaterThanOrEqual(44);
    expect(height).toBeGreaterThanOrEqual(44);
    expect(visible).toBe(true);
  }
}

for (const [width, height, scheme] of [
  [320, 667, "light"],
  [390, 844, "dark"],
  [440, 956, "dark"],
] as const) {
  test(
    `phone overview and account pages fit at ${width}px`,
    { tag: "@phone" },
    async ({ page }, info) => {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
      await fundedAccount(page);
      const nav = page.locator(".mobile-tabs");
      await expect(nav.locator(".mobile-tab-label")).toHaveText([
        "Overview",
        "Transfers",
        "Activity",
        "More",
      ]);
      await expect(page.locator(".quick-action")).toHaveCount(5);
      await expect(page.locator(".quick-actions")).toBeInViewport({ ratio: 1 });
      await expect(page.getByTestId("private-balance")).toHaveText(
        "$25.00000000",
      );
      await expect(page.locator(".peace-card[data-all-clear]")).toBeHidden();
      await expect(page.getByTestId("asset-USDC")).toBeVisible();
      await fits(page);
      const capture = (title: string) =>
        shot(page, info.project.name + "-" + title);
      await capture("Overview");
      await page.getByRole("button", { name: "Hide balance" }).click();
      await expect(page.locator(".balance-card")).not.toContainText("$25");
      await expect(page.locator(".overview-assets")).not.toContainText("$25");
      await page.getByRole("button", { name: "Show balance" }).click();
      await page.locator(".quick-action").filter({ hasText: "Send" }).click();
      const form = page.locator(".transfers-page form").first();
      await expect(form.locator(".transfer-address")).toBeVisible();
      await fits(page);
      await capture("Send");
      const review = form.getByRole("button", { name: /Review transfer/ });
      await review.scrollIntoViewIfNeeded();
      expect(
        await review.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return el.contains(
            document.elementFromPoint(
              rect.x + rect.width / 2,
              rect.y + rect.height / 2,
            ),
          );
        }),
      ).toBe(true);
      for (const title of [
        "Proof of funds",
        "Settings",
        "Activity",
        "Shield",
        "Swap",
      ]) {
        await navigateMobile(page, title);
        await expect(page.locator(".topnav-title")).toHaveText(title);
        await fits(page);
        await capture(title);
        if (title === "Proof of funds") {
          if (info.project.name === "iPhone") {
            await expect(page.locator(".aml-verify")).toContainText(
              "Funding addresses aren’t screened.",
            );
          }
          const report = page.locator(".aml-generate");
          await report.getByText("Date range", { exact: true }).click();
          await expect(report.locator('input[type="date"]')).toHaveCount(2);
          await report.getByRole("button", { name: "Generate report" }).click();
          await expect(report.getByRole("alert")).toHaveText(
            "Choose both dates.",
          );
        }
        if (title === "Settings") {
          await expect(
            page.getByRole("group", { name: "Appearance" }),
          ).toBeVisible();
          await checkCollectionHelp(page, info.project.name === "iPhone");
          if (info.project.name === "iPhone") {
            await expect(
              page.getByText("App version", { exact: true }),
            ).toBeAttached();
            const support = page.getByRole("link", { name: "App support" });
            const url = "https://sealpool.app/support";
            await expect(support).toHaveAttribute("href", url);
            await support.click();
            await expect(page.locator("html")).toHaveAttribute(
              "data-external",
              url,
            );
          }
        }
      }
    },
  );
}

test("the asset page opens from the balance, restores Overview and starts a private transfer", async ({
  page,
}, info) => {
  await fundedAccount(page);
  const row = page.getByTestId("asset-USDC");
  const sheet = page.locator(".asset-page");
  const rowButton = row.getByRole("button", { name: /^USDC/ });
  await rowButton.click();
  await expect(sheet).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(sheet).toContainText("USD Coin");
  await expect(sheet).toContainText("Private balance");
  await expect(sheet).toContainText("Net APY");
  await expect(
    sheet.getByRole("group", { name: "Actions" }).getByRole("button"),
  ).toHaveText(["Shield", "Swap", "Send", "Unshield"]);
  await sheet.getByRole("button", { name: "Hide balance" }).click();
  // Hiding the balance must also hide the derived daily amount.
  await expect(sheet.locator(".asset-page-balance strong")).toHaveText([
    "•••• USDC",
    "••••",
  ]);
  await sheet.getByRole("button", { name: "Show balance" }).click();
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(rowButton).toBeFocused();
  // The number and the APY are part of the same hit target.
  await row.evaluate((element) =>
    element.scrollIntoView({ block: "center", behavior: "instant" }),
  );
  const number = await row.locator(".asset-table-number").first().boundingBox();
  expect(number).not.toBeNull();
  const x = number!.x + number!.width / 2;
  const y = number!.y + number!.height / 2;
  const mac = info.project.name === "macOS";
  if (mac) await page.mouse.click(x, y);
  else await page.touchscreen.tap(x, y);
  await expect(sheet).toBeVisible();
  await expect(page.locator(".topnav-deposit")).toBeHidden();
  if (mac) {
    await expect(page.locator(".mac-sidebar")).toBeVisible();
    await expect(page.locator(".topnav .asset-back")).toBeInViewport();
    await expect(page.locator(".topnav-title")).toHaveText("USDC");
    for (const width of [1024, 1271, 1512]) {
      await page.setViewportSize({ width, height: 830 });
      const extent = await sheet.evaluate((el) => ({
        edge: el.getBoundingClientRect().right,
        overflow: el.scrollWidth - el.clientWidth,
      }));
      expect(extent.edge).toBeLessThanOrEqual(width);
      expect(extent.overflow).toBeLessThanOrEqual(1);
      await shot(page, info.project.name + "-Asset");
    }
  }
  const send = sheet.getByRole("button", { name: "Send", exact: true });
  await expect(send).toBeEnabled();
  await shot(page, info.project.name + "-Asset");
  await send.click();
  const transfer = page.getByRole("tabpanel", { name: "Send" });
  await expect(transfer).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(sheet).toBeHidden();
  await expect(
    transfer.getByRole("button", { name: "Transfer asset" }),
  ).toContainText("USDC");
  await expect(transfer.getByLabel("To", { exact: true })).toHaveValue("");
  await expect(transfer.getByLabel("Amount", { exact: true })).toHaveValue("");
  await expect(
    page.locator(mac ? ".mac-sidebar .active" : ".mobile-tabs .active"),
  ).toHaveAccessibleName(/Transfers|Shielded transfers/);
  await shot(page, info.project.name + "-AssetSend");
});

test(
  "app wallet shows the full allowance and declines on cancel or lock",
  { tag: "@app" },
  async ({ page }, info) => {
    await installPool(page, mock);
    await expect(page.locator("main")).toBeVisible();
    const approve = async () => {
      await page.evaluate(async () => {
        const path = "/src/components/WalletApproval.tsx";
        const { confirmWalletAction } = await import(/* @vite-ignore */ path);
        const controller = new AbortController();
        const to = "0x" + "1".repeat(40);
        const request = {
          kind: "transaction",
          address: "0x" + "3".repeat(40),
          chainId: 11155111,
          to,
          value: 0n,
          maxGasCost: 42000000000000n,
          nonce: 7,
          data: "0x095ea7b3" + "0".repeat(24) + "2".repeat(40) + "f".repeat(64),
        };
        delete document.body.dataset.reviewed;
        window.addEventListener("test-lock", () => controller.abort(), {
          once: true,
        });
        void confirmWalletAction(request, controller.signal, [
          { symbol: "USDC", address: to, decimals: 6 },
        ]).then((accepted: boolean) => {
          document.body.dataset.reviewed = String(accepted);
        });
      });
      const dialog = page.getByRole("dialog", {
        name: "Review token approval",
      });
      await expect(dialog.getByText("Unlimited USDC")).toBeVisible();
      await expect(dialog).toHaveAccessibleDescription(
        /The spender can move tokens up to this limit/,
      );
      await expect(dialog.locator(".wallet-approval-note")).toBeInViewport({
        ratio: 1,
      });
      await expect(dialog.locator("[data-unlimited]")).toBeInViewport({
        ratio: 1,
      });
      await expect(
        dialog.getByRole("button", { name: "Cancel" }),
      ).toBeFocused();
      await expect(dialog.getByText("0x" + "2".repeat(40))).toBeVisible();
      await expect(dialog.getByText("0.000042 ETH")).toBeVisible();
      await expect(
        dialog.getByRole("button", { name: "Sign and send" }),
      ).toBeInViewport({ ratio: 1 });
      return dialog;
    };
    const dialog = await approve();
    await expect(dialog.getByText("0.000042 ETH")).toBeInViewport({ ratio: 1 });
    await shot(page, info.project.name + "-Approval");
    if (info.project.name === "iPhone") {
      await page.setViewportSize({ width: 320, height: 568 });
      await expect(dialog.locator(".wallet-approval-note")).toBeInViewport({
        ratio: 1,
      });
      await dialog.getByText("Raw data").click();
      await expect(dialog.locator("details pre")).toBeInViewport({ ratio: 1 });
      await expect(
        dialog.getByRole("button", { name: "Cancel" }),
      ).toBeInViewport({
        ratio: 1,
      });
      expect(
        await dialog.evaluate((el) => el.scrollWidth - el.clientWidth),
      ).toBe(0);
      await shot(page, info.project.name + "-Raw");
    }
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(page.locator("body")).toHaveAttribute(
      "data-reviewed",
      "false",
    );
    await approve();
    await page.evaluate(() => dispatchEvent(new Event("test-lock")));
    await expect(page.locator("body")).toHaveAttribute(
      "data-reviewed",
      "false",
    );
    await expect(dialog).toHaveCount(0);
    await approve();
    await page.keyboard.press("Escape");
    await expect(page.locator("body")).toHaveAttribute(
      "data-reviewed",
      "false",
    );
    await expect(dialog).toHaveCount(0);
    await approve();
    await dialog.getByRole("button", { name: "Sign and send" }).click();
    await expect(page.locator("body")).toHaveAttribute("data-reviewed", "true");
  },
);

async function changeLanguage(page: Page, locale: string) {
  await page.evaluate(async (locale) => {
    const modulePath = "/src/language.ts";
    const { showLanguage } = await import(/* @vite-ignore */ modulePath);
    await showLanguage(locale);
    await document.fonts.ready;
  }, locale);
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
}

test("Settings jumps to the selected section and moves keyboard focus", async ({
  page,
}, info) => {
  await fundedAccount(page);
  if (info.project.name === "macOS")
    await page
      .locator(".mac-sidebar")
      .getByRole("button", { name: "Settings" })
      .click();
  else await navigateMobile(page, "Settings");
  const picker = page.getByRole("combobox", { name: "Jump to section" });
  await expect(picker).toBeVisible();
  const origin =
    info.project.name === "Safari" ? "" : "https://app.sealpool.app";
  await expect(page.getByRole("link", { name: "View pool" })).toHaveAttribute(
    "href",
    origin + "/stats",
  );
  await expect(
    page.getByRole("link", { name: "Relayer dashboard" }),
  ).toHaveAttribute("href", origin + "/relayer");
  if (info.project.name !== "Safari") {
    const docs = page.getByRole("link", { name: "Docs", exact: true });
    await expect(docs).toHaveAttribute("href", "https://docs.sealpool.app/");
    await expect(
      page
        .locator(".settings-panel")
        .getByRole("link", { name: "Docs", exact: true }),
    ).toBeVisible();
  }
  const heading = page.getByRole("heading", { name: "Account and backup" });
  await picker.selectOption({ label: "Account and backup" });
  await expect(heading).toBeFocused();
  await expect(heading).toBeInViewport({ ratio: 1 });
  const bar = (await page.locator(".topnav").boundingBox())!;
  expect((await heading.boundingBox())!.y).toBeGreaterThanOrEqual(
    bar.y + bar.height,
  );
  await expect(picker.locator("option:checked")).toHaveText("Your experience");

  await picker.selectOption({ label: "Advanced" });
  await expect(page.locator(".advanced-settings")).toHaveAttribute("open", "");
  await expect(page.locator(".advanced-settings > summary")).toBeFocused();
});

test(
  "long translations keep the order tabs, transfer recipients and settings readable",
  { tag: "@phone" },
  async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 667 });
    await installPool(page, mock);
    await page
      .getByRole("button", { name: "Try sandbox mode", exact: true })
      .click();
    const network = page.locator(".topnav .network-name");
    await expect(network).toBeVisible();
    for (const locale of ["tr", "ja", "en"]) {
      await changeLanguage(page, locale);
      expect(
        await network.evaluate((el) => el.scrollWidth - el.clientWidth),
        locale,
      ).toBeLessThanOrEqual(1);
      await fits(page);
    }
    await page.setViewportSize({ width: 320, height: 667 });
    for (const [name, selector] of [
      ["Swap", ".swap-order-tabs"],
      ["Transfers", ".transfer-row-main"],
      ["Settings", ".intent-timeout-presets"],
    ]) {
      await navigateMobile(page, name);
      const group = page.locator(selector).first();
      await expect(group).toBeVisible();
      for (const locale of ["es", "ru", "pt-BR", "en"]) {
        await changeLanguage(page, locale);
        const overflows = await group.evaluate((element) =>
          [element, ...element.querySelectorAll("button, label, strong, small")]
            .filter((part) => part.scrollWidth > part.clientWidth + 1)
            .map((part) => part.className),
        );
        expect.soft(overflows, name + " " + locale).toEqual([]);
        if (name === "Swap") {
          const lines = await group.locator("button").evaluateAll((buttons) =>
            buttons.slice(0, 2).map((button) => {
              const text = document.createRange();
              text.selectNodeContents(button);
              return text.getClientRects().length;
            }),
          );
          expect.soft(lines, locale).toEqual([1, 1]);
        }
      }
    }
  },
);

test(
  "mobile languages keep tabs, actions and setup on screen",
  { tag: "@phone" },
  async ({ page }, info) => {
    await fundedAccount(page);
    for (const locale of [
      "zh-CN",
      "ru",
      "es",
      "pt-BR",
      "ko",
      "ja",
      "tr",
      "en",
    ]) {
      await changeLanguage(page, locale);
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 780 });
        await expect(page.getByTestId("asset-USDC")).toBeVisible();
        await expect(page.locator(".quick-action")).toHaveCount(5);
        const issues = await page.evaluate(() => {
          const items = document.querySelectorAll<HTMLElement>(
            ".quick-action span:last-child, .mobile-tab-label, .topnav .network-tag",
          );
          return [...items]
            .filter((item) => {
              const rect = item.getBoundingClientRect();
              const line = parseFloat(getComputedStyle(item).lineHeight);
              return (
                rect.left < 0 ||
                rect.right > innerWidth + 0.5 ||
                item.scrollWidth > item.clientWidth + 1 ||
                (item.matches(
                  ".quick-action span:last-child, .mobile-tab-label",
                ) &&
                  rect.height > 1.5 * line)
              );
            })
            .map((item) => item.textContent);
        });
        expect.soft(issues, `${locale} ${width}px`).toEqual([]);
        expect
          .soft(await page.evaluate(() => document.documentElement.scrollWidth))
          .toBe(width);
        if (width === 390 && locale !== "en")
          await shot(page, info.project.name + "-" + locale);
      }
    }
  },
);

test("denied camera access keeps the recipient field available and the timings fit", async ({
  page,
}, info) => {
  // Never request the host's camera. A denial must have a path back to typing.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => {
          throw new DOMException("Denied", "NotAllowedError");
        },
      },
    });
  });
  await fundedAccount(page);
  if (info.project.name === "macOS")
    await page
      .locator(".mac-sidebar")
      .getByRole("button", { name: "Shielded transfers" })
      .click();
  else await page.locator(".quick-action").filter({ hasText: "Send" }).click();
  const form = page.locator(".transfers-page form").first();
  await form
    .getByRole("button", { name: "Scan SEAL address QR code" })
    .first()
    .click();
  const scanner = form.getByRole("region", { name: "Scan SEAL address" });
  await expect(scanner).toBeVisible();
  const preview = scanner.locator("video");
  await expect(preview).toBeVisible();
  expect((await preview.boundingBox())!.width).toBeGreaterThan(
    (await form.locator(".transfer-address").boundingBox())!.width * 0.75,
  );
  await expect(scanner.getByRole("alert")).toContainText(
    info.project.name === "Safari" ? "your browser" : "Settings",
  );
  await scanner.getByRole("button", { name: "Paste address instead" }).click();
  await expect(scanner).toBeHidden();
  await expect(form.locator(".transfer-address")).toBeFocused();
  if (info.project.name === "macOS")
    await page
      .locator(".mac-sidebar")
      .getByRole("button", { name: "Settings" })
      .click();
  else await navigateMobile(page, "Settings");
  await page.locator(".advanced-settings > summary").click();
  const panel = page.getByRole("region", {
    name:
      info.project.name === "Safari"
        ? "Browser proof benchmark"
        : "On-device proof benchmark",
  });
  await expect(panel).toBeVisible();
  if (info.project.name === "macOS") {
    await expect(panel.locator("tbody tr")).toHaveCount(4);
  } else {
    await page.setViewportSize({ width: 320, height: 667 });
    const details = panel.locator(".proof-trials details");
    await expect(details).toHaveCount(4);
    await details.first().locator("summary").click();
    await expect(details.first()).toContainText("Time / note");
    for (const item of await details.all()) {
      expect(
        await item.evaluate((el) => el.scrollWidth - el.clientWidth),
      ).toBeLessThanOrEqual(1);
    }
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(320);
    await shot(page, info.project.name + "-Proofs");
  }
});

test(
  "More fits on an SE and clears on rotation into the wider landscape toolbar",
  { tag: "@phone" },
  async ({ page }, info) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await fundedAccount(page);
    await page.addStyleTag({
      content: `
    :root { --safe-top: 20px !important; }
    @media (orientation: landscape) {
      :root { --safe-top: 0px !important; --safe-left: 62px !important; --safe-right: 62px !important; --safe-bottom: 21px !important; }
    }
  `,
    });
    const more = page
      .locator(".mobile-tabs")
      .getByRole("button", { name: "More" });
    await more.click();
    const list = page.getByRole("navigation", { name: "More pages" });
    await expect(list.getByRole("button")).toHaveCount(8);
    const groups = list.getByRole("group");
    if (info.project.name === "iPhone") {
      await expect(groups).toHaveCount(2);
      const top = await groups.first().boundingBox();
      const bottom = await groups.last().boundingBox();
      expect(bottom!.y).toBeGreaterThan(top!.y + top!.height);
    } else {
      await expect(groups).toHaveCount(1);
    }
    await expect(more).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator(".mobile-tabs .active")).toHaveAccessibleName(
      "More",
    );
    const rows = await list.getByRole("button").evaluateAll((buttons) =>
      buttons.map((button) => {
        const { x, y, width, height } = button.getBoundingClientRect();
        return {
          height,
          reachable: button.contains(
            document.elementFromPoint(x + width / 2, y + height - 2),
          ),
        };
      }),
    );
    for (const row of rows) {
      expect(row.height).toBeGreaterThanOrEqual(44);
      expect(row.reachable).toBe(true);
    }
    await shot(page, info.project.name + "-More");
    await page.setViewportSize({ width: 852, height: 393 });
    await expect(list).toBeHidden();
    await expect(page.locator(".mobile-tabs")).toBeHidden();
    const card = page.locator(".overview-top .balance-card");
    await expect(card).toBeVisible();
    await expect(card.getByTestId("private-balance")).toContainText("$25.00");
    if (info.project.name === "Safari")
      await expect(page.locator(".storage-reminder")).toHaveCSS(
        "position",
        "static",
      );
    const header = page.locator(".topnav");
    await expect
      .poll(() => header.evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBeLessThanOrEqual(0);
    for (const element of [
      card,
      header.locator(".brand"),
      header.locator(".topbar-actions"),
    ]) {
      const rect = await element.boundingBox();
      expect(rect!.x).toBeGreaterThanOrEqual(62);
      expect(rect!.x + rect!.width).toBeLessThanOrEqual(852 - 62);
    }
    await shot(page, info.project.name + "-Landscape");
    await page.setViewportSize({ width: 375, height: 667 });
    await expect(more).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator(".mobile-tabs .active")).toHaveAccessibleName(
      "Overview",
    );
    await expect(card).toBeVisible();
  },
);

test(
  "the balance uses the website's type and spinning wheels at the same instants",
  { tag: "@app" },
  async ({ browser, page }, info) => {
    const desktop = info.project.name === "macOS";
    const baseURL = info.config.projects.find(
      (project) => project.name === "Safari",
    )!.use.baseURL;
    const web = await browser.newContext({
      ...devices[desktop ? "Desktop Safari" : "iPhone 15"],
      viewport: page.viewportSize()!,
      baseURL,
    });
    try {
      const frames = async (target: Page) => {
        await installPool(target, mock);
        await expect(target.locator(".app-shell")).toBeVisible();
        const start = new Date("2026-01-01T12:00:00Z").valueOf();
        await target.clock.setFixedTime(start);
        await target.evaluate(async () => {
          const path = "/e2e/fixtures/live-values.tsx";
          const { mountLiveValues } = await import(/* @vite-ignore */ path);
          const show = mountLiveValues();
          document
            .getElementById("live-values-fixture")!
            .classList.add("overview-top");
          show({ balance: 986.76907194, apr: 0.05 });
        });
        const figure = target.locator("#live-values-fixture .live-balance");
        await expect(figure).toHaveText("$986.76907194");
        await target.evaluate(async () => {
          await document.fonts.ready;
        });
        const read = () =>
          figure.evaluate(async (el) => {
            // Keep the frame loop running, fixing only the wall clock that drives the estimate.
            await new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            );
            const type = (part: Element) => {
              const {
                fontFamily,
                fontSize,
                fontWeight,
                letterSpacing,
                fontVariantNumeric,
                color,
              } = getComputedStyle(part);
              return {
                fontFamily,
                fontSize,
                fontWeight,
                letterSpacing,
                fontVariantNumeric,
                color,
              };
            };
            return {
              value: el.textContent!,
              main: type(el.firstElementChild!),
              tail: type(el.querySelector(".micro-digits")!),
              wheels: Array.from(
                el.querySelectorAll<HTMLElement>(".odometer-wheel"),
                (wheel) => {
                  const after = getComputedStyle(wheel, "::after");
                  return {
                    motion: wheel.dataset.wheel,
                    roll: wheel.style.getPropertyValue("--odometer-roll"),
                    name: after.animationName,
                    duration: after.animationDuration,
                    timing: after.animationTimingFunction,
                  };
                },
              ),
            };
          });
        // The quote's very first frame has no elapsed time to measure a rate.
        await target.clock.setFixedTime(start + 125);
        const first = await read();
        expect(first.main.fontFamily).toContain("Manrope");
        expect(first.main.fontWeight).toBe("600");
        expect(first.tail.fontWeight).toBe("450");
        expect(first.wheels).toHaveLength(11);
        expect(first.wheels.at(-1)).toMatchObject({
          motion: "spin-up",
          name: "odometer-spin",
          duration: "0.22s",
          timing: "linear",
        });
        expect(first.wheels.some((wheel) => wheel.motion === "roll")).toBe(
          true,
        );
        await target.clock.setFixedTime(start + 1000);
        const next = await read();
        expect(Number(next.value.slice(1))).toBeGreaterThan(
          Number(first.value.slice(1)),
        );
        return { first, next };
      };
      const app = await frames(page);
      expect(app).toEqual(await frames(await web.newPage()));
    } finally {
      await web.close();
    }
  },
);

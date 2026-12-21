import { expect, test } from "./fixtures/test";
import { accountSignup } from "./fixtures/account-setup";
// The hosted Sepolia build: a development server never redirects its root and
// serves its local deployment. Build and serve it with:
//   just build-testnet
//   VITE_CONFIG_URL=/testnet-config.json npx --no-install vite preview apps/web --port 4176 --host 127.0.0.1

function hostedWallet() {
  return (
    process.env.SEAL_HOSTED_TEST_URL ||
    test.info().config.metadata.hostedURL ||
    "http://127.0.0.1:4176"
  );
}

test("hosted root opens the Sepolia account and both app routes stay free of analytics", async ({
  page,
}) => {
  const hosted = hostedWallet();
  const analytics: string[] = [];
  // Check the actual deployment catalog and bundled UI with external services offline.
  await page.context().route(
    (url) => url.protocol === "https:",
    (route) => route.abort(),
  );
  page.on("request", (request) => {
    if (
      /vercel-insights|_vercel\/insights|va\.vercel-scripts/.test(request.url())
    )
      analytics.push(request.url());
  });
  // First visits show signup before the network menu. Check the deployment
  // actually loaded by the app, including after a reload.
  for (const reload of [false, true]) {
    const catalog = page.waitForResponse(hosted + "/testnet-config.json");
    if (reload) await page.reload();
    else await page.goto(hosted + "/");
    const deployment = await (await catalog).json();
    expect(deployment.chainId).toBe(11155111);
    await expect(page).toHaveURL(hosted + "/");
    await expect(accountSignup(page)).toBeVisible();
    await expect(
      page.locator(".network-tag .network-logo-sandbox"),
    ).toHaveCount(0);
  }
  await page.goto(hosted + "/sandbox");
  await expect(
    page.getByRole("button", { name: "Network: Sandbox", exact: true }),
  ).toBeVisible();
  expect(analytics).toEqual([]);
});

test("the testnet dispenser works offline as an entry to link creation", async ({
  page,
  context,
}) => {
  const hosted = hostedWallet();
  const requests: string[] = [];
  await context.route(
    (url) => url.protocol === "https:",
    (route) => {
      const request = route.request();
      requests.push(request.method() + " " + new URL(request.url()).pathname);
      return route.abort();
    },
  );
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(hosted + "/testnet/");
  await expect(page.getByText("Dispenser unavailable")).toBeVisible();
  await page.getByRole("button", { name: "Donate", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Donate link" }),
  ).toBeDisabled();
  expect(requests).toEqual(["GET /relay/testnet/status"]);

  const tab = context.waitForEvent("page");
  await page.getByRole("link", { name: "Open Transfers" }).click();
  const wallet = await tab;
  await expect(
    wallet.getByRole("button", { name: "As a link", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(
    page.getByRole("heading", { name: "Donate a payment" }),
  ).toBeVisible();
});

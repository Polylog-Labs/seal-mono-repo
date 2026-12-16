import { expect, test } from "./fixtures/test";
// The hosted Sepolia build: a development server never redirects its root and
// serves its local deployment. Build and serve it with:
//   just build-testnet
//   VITE_CONFIG_URL=/testnet-config.json npx --no-install vite preview apps/web --port 4176 --host 127.0.0.1

test("hosted root opens the Sepolia account and both app routes stay free of analytics", async ({
  page,
}) => {
  const hosted =
    process.env.SEAL_HOSTED_TEST_URL ||
    test.info().config.metadata.hostedURL ||
    "http://127.0.0.1:4176";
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
  await page.goto(hosted + "/");
  // The account lives at the root: the address stays as it is.
  await expect(page).toHaveURL(hosted + "/");
  await expect(
    page.getByRole("button", { name: "Network: Sepolia", exact: true }),
  ).toBeVisible();
  await expect(page.locator(".network-tag .network-logo-sandbox")).toHaveCount(
    0,
  );
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Network: Sepolia", exact: true }),
  ).toBeVisible();
  await page.goto(hosted + "/sandbox");
  await expect(
    page.getByRole("button", { name: "Network: Sandbox", exact: true }),
  ).toBeVisible();
  expect(analytics).toEqual([]);
});

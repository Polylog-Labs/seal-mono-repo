import { test, expect } from "./fixtures/test";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";

// Benchmarking must work without wallet access or a local/testnet feature gate.
test("Advanced batch benchmark compares note counts without a wallet on a public network", async ({
  page,
}) => {
  test.setTimeout(1_200_000);
  // The SealPool deployment `just dev-fork` writes and serves as /local-config.json.
  const config = JSON.parse(
    readFileSync(
      process.env.SEAL_TEST_CONFIG ||
        new URL("../../../.local/position-fork/config.json", import.meta.url),
      "utf8",
    ),
  );
  await page.route("**/local-config.json", (route) =>
    route.fulfill({
      json: {
        ...config,
        local: false,
        chainId: 11155111,
        chainName: "Sepolia",
        // Key discovery is loopback-only; the served key stays pinned.
        relayerDiscoverKey: undefined,
      },
    }),
  );
  const sentTransactions: string[] = [];
  page.on("request", (request) => {
    try {
      const body = request.postDataJSON();
      for (const rpc of Array.isArray(body) ? body : [body])
        if (
          rpc?.method &&
          /sendTransaction|sendRawTransaction|signTypedData|personal_sign/.test(
            rpc.method,
          )
        )
          sentTransactions.push(rpc.method);
    } catch {
      /* Static requests have no JSON body. */
    }
  });
  await page.goto("/");
  await page
    .getByRole("button", { name: "Settings", exact: true })
    .first()
    .click();
  await expect(
    page.getByRole("heading", { name: "Browser proof benchmark" }),
  ).not.toBeVisible();
  await page.getByText("Advanced", { exact: true }).click();
  const section = page.getByRole("region", { name: "Browser proof benchmark" });
  await expect(
    section.getByRole("button", { name: "Run proof benchmark" }),
  ).toBeEnabled();
  await expect(section.getByLabel("Benchmark input notes")).toHaveValue(
    "compare",
  );
  await expect(section.locator("tbody tr")).toHaveCount(4);
  await section.getByLabel("Benchmark action").selectOption("All");
  await expect(section.locator("tbody tr")).toHaveCount(16);
  await section.getByLabel("Benchmark action").selectOption("Combine");
  await section.getByRole("button", { name: "Run proof benchmark" }).click();
  await expect(
    section.getByRole("button", { name: "Stop after current proof" }),
  ).toBeVisible();
  await Promise.race([
    expect(
      section.getByText("All 4 proofs verified.", { exact: true }),
    ).toBeVisible({ timeout: 1_100_000 }),
    section
      .getByRole("alert")
      .waitFor({ state: "visible", timeout: 1_100_000 })
      .then(async () => {
        throw new Error(await section.getByRole("alert").innerText());
      }),
  ]);
  const downloaded = page.waitForEvent("download");
  await section
    .getByRole("button", { name: "Download proofs & timings" })
    .click();
  const report = JSON.parse(
    readFileSync((await (await downloaded).path())!, "utf8"),
  );
  expect(report.results.map((row: any) => row.inputCount)).toEqual([
    1, 2, 4, 8,
  ]);
  for (const row of report.results) {
    expect(row.proof.method).toBe("consolidate");
    expect(row.proof.publicValues).toHaveLength(93);
    expect(row.proof.proof).toMatch(/^0x[0-9a-f]+$/i);
    expect(row.milliseconds).toBeGreaterThan(0);
    expect(row.millisecondsPerNote).toBeCloseTo(
      row.milliseconds / row.inputCount,
    );
    expect(row.proofCount).toBe(1);
    expect(row.transactionCount).toBe(1);
    expect(row.depth).toBe(32);
    expect(row.threads).toBeGreaterThan(0);
    expect(row.threads).toBeLessThanOrEqual(4);
  }
  expect(sentTransactions).toEqual([]);
  mkdirSync(".local/benchmarks", { recursive: true });
  writeFileSync(
    ".local/benchmarks/combined-note-counts.json",
    JSON.stringify(report, null, 2),
  );
  await page.screenshot({
    path: "test-results/batch-benchmark-desktop.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await expect(
    section.getByRole("button", { name: "Download proofs & timings" }),
  ).toBeVisible();
});

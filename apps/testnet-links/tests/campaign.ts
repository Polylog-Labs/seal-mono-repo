import { chromium } from "playwright";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { once } from "node:events";
import { freePort } from "../../../scripts/lib/local-postgres.ts";
import { Inventory, publish, wallet } from "../server/inventory.ts";
import { tester } from "../server/tester.ts";
import { type Challenge } from "../work.ts";
import { solve } from "./solve.ts";

const dir = mkdtempSync(join(tmpdir(), "links-campaign-"));
const path = join(dir, "db");
const count = 50;
const bits = Number(process.env.WORK_BITS ?? 15);
const expires = Date.now() + 24 * 3600_000;
const tickets = Array.from({ length: count }, (_, i) => ({
  commitment: "fixture-" + i,
  code: "demo" + i,
}));
publish(
  path,
  { id: "browser", asset: "USDT", amount: "10.123456", count, expires },
  tickets,
);
const port = await freePort();
const origin = "http://127.0.0.1:" + port;
let db = new Inventory(path, bits);
let server = tester(db, origin).listen(port, "127.0.0.1");
const browser = await chromium.launch({ headless: true });
const issued = new Set<string>();
function check(link: string) {
  assert(link.startsWith(wallet + "#claim=demo"));
  assert(!issued.has(link));
  issued.add(link);
}
async function post<T>(path: string, data: unknown) {
  const r = await fetch(origin + "/api/" + path, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  assert.equal(r.status, 200);
  return (await r.json()) as T;
}
async function stop() {
  server.close();
  await once(server, "close");
  db.close();
}
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  let attempts = 0;
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (r) => {
    assert(!r.url().includes("#claim="));
    if (r.url().endsWith("/challenge")) attempts++;
  });
  await page.goto(origin);
  await page.locator("#stock", { hasText: "50 of 50" }).waitFor();
  assert.equal(await page.textContent("#amount"), "10.123456 test USDT");
  assert.equal(attempts, 0);
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
    true,
  );
  for (const route of [
    "/operator",
    "/api/fund",
    "/api/preview",
    "/account",
    "/inventory.sqlite",
    "/server/operator.ts",
  ]) {
    assert.equal((await fetch(origin + route)).status, 404);
  }
  await page.click("#start");
  await page.click("#cancel");
  assert.equal(db.status(Date.now()).remaining, 50);
  const t = performance.now();
  await page.click("#start");
  await page.locator("#claim").waitFor({ timeout: 120_000 });
  console.log(
    "Chromium first success, bits=%d time_ms=%d",
    bits,
    Math.round(performance.now() - t),
  );
  const link = (await page.locator("#claim").getAttribute("href"))!;
  check(link);
  assert.equal(
    await page.locator("#claim").getAttribute("rel"),
    "noreferrer noopener",
  );
  assert.equal(db.status(Date.now()).remaining, 49);
  await page.reload();
  await page.locator("#claim").waitFor();
  assert.equal(await page.locator("#claim").getAttribute("href"), link);
  assert.equal(db.status(Date.now()).remaining, 49);
  await page.close();
  await stop();
  db = new Inventory(path, 12);
  server = tester(db, origin).listen(port, "127.0.0.1");
  await once(server, "listening");
  const retry = await browser.newPage();
  let deliveries = 0;
  await retry.route("**/api/redeem", async (route) => {
    const response = await route.fetch();
    deliveries++;
    assert.equal(response.status(), 200);
    await route.abort();
  });
  await retry.goto(origin);
  await retry.click("#start");
  await retry.getByRole("button", { name: "Retry" }).waitFor();
  assert.equal(deliveries, 1);
  await retry.reload();
  await retry.locator("#claim").waitFor();
  check((await retry.locator("#claim").getAttribute("href"))!);
  assert.equal(db.status(Date.now()).remaining, 48);
  await retry.close();
  // Exercise the remaining inventory with simultaneous POSTs in pairs. The
  // test uses synthetic codes and a lower difficulty for this throughput pass.
  for (let i = 0; i < 12; i++) {
    const requests = await Promise.all(
      Array.from({ length: 4 }, async () => {
        const token = randomBytes(32).toString("hex");
        const c = await post<Challenge>("challenge", { token });
        return { token, until: c.until, nonces: solve(c) };
      }),
    );
    await Promise.all(
      requests.map(async (request) => {
        const [a, b] = await Promise.all([
          post<{ link: string }>("redeem", request),
          post<{ link: string }>("redeem", request),
        ]);
        assert.equal(a.link, b.link);
        check(a.link);
      }),
    );
  }
  assert.equal(issued.size, 50);
  const empty = await browser.newPage();
  await empty.goto(origin);
  await empty.getByText("No links left").waitFor();
  assert.equal(await empty.isVisible("#start"), false);
  assert.deepEqual(errors, []);
  console.log(
    "50 distinct fixture links, retry, reload, restart, concurrent requests, cancellation and empty state passed",
  );
} finally {
  await browser.close();
  await stop();
  rmSync(dir, { recursive: true, force: true });
}

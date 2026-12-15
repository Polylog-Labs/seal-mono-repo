import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Inventory, publish, wallet } from "../server/inventory.ts";
import { type Challenge } from "../work.ts";
import {
  account,
  lockCampaign,
  terms,
  assetPosition,
  configured,
  type Deployment,
} from "../server/funding.ts";

import { solve } from "./solve.ts";
const token = () => randomBytes(32).toString("hex");
const now = Date.now();
const expires = now + 24 * 3600_000;
const deployment = configured as Deployment;
const selection = assetPosition(deployment, "USDC");
const metadata = {
  id: "unit",
  asset: "USDC" as const,
  amount: "0.01",
  count: 2,
  expires,
};
const tickets = [
  { commitment: "a", code: "demo1" },
  { commitment: "b", code: "demo2" },
];
test("only idle USDC and USDT at six decimals are eligible", () => {
  const usd = deployment.positions.find((p) => p.id === selection.position)!;
  assert.equal(assetPosition(deployment, "USDT").asset, "USDT");
  for (const other of ["ETH", "WETH", undefined, "usdc"])
    assert.throws(() => assetPosition(deployment, other), /USDC or USDT/);
  for (const positions of [
    [],
    [usd, usd],
    [{ ...usd, mode: "aave" as const }],
    [{ ...usd, decimals: 18 }],
    [{ ...usd, id: "0x00" }],
  ])
    assert.throws(
      () => assetPosition({ ...deployment, positions }, "USDC"),
      /matching idle token/,
    );
});
test("campaign limits and time bounds", () => {
  assert.equal(terms(selection, 50, "10.123456", 2, 1n, now).count, 50);
  for (const [count, amount, hours] of [
    [51, "0.01", 2],
    [0, "0.01", 2],
    [2, "1.1234567", 2],
    [1, "0.00", 2],
    [1, "0.02", 1],
    [1, "0.2", 145],
    [1, "0.500000000000000001", 3],
  ])
    assert.throws(() => terms(selection, count, amount, hours, 1n, now));
});

test("a valid request allocates at most one ticket across a restart", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "links-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "db");
  assert.throws(() => publish(path, metadata, [tickets[0], tickets[0]]));
  assert.throws(() => publish(path, metadata, tickets.slice(1)));
  publish(path, metadata, tickets);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  let db = new Inventory(path, 12);
  t.after(() => db.close());
  assert.throws(() => new Inventory(path, 0));
  const one = token(),
    two = token(),
    three = token();
  const c = db.challenge(one, now) as Challenge;
  const solution = solve(c);
  assert.throws(() => db.redeem(one, c.until, solution.slice(1), now));
  assert.throws(() => db.redeem(one, c.until, solution.with(1, -1), now));
  assert.throws(() =>
    db.redeem(one, c.until, solution.with(2, 0x100000000), now),
  );
  assert.throws(() => db.redeem(two, c.until, solution, now));
  assert.throws(() => db.redeem(one, c.until, solution, c.until), /expired/);
  assert.equal(db.status(now).remaining, 2);
  const link = db.redeem(one, c.until, solution, now);
  assert.equal(link.link, wallet + "#claim=demo1");
  db.close();
  db = new Inventory(path, 12);
  assert.throws(() => publish(path, metadata, tickets));
  assert.deepEqual(db.challenge(one, c.until + 1), link);
  assert.deepEqual(db.redeem(one, c.until, solution, c.until + 1), link);
  const c2 = db.challenge(two, now) as Challenge;
  const c3 = db.challenge(three, now) as Challenge;
  assert.equal(db.status(now).remaining, 1);
  const other = db.redeem(two, c2.until, solve(c2), now);
  assert.notEqual(other.link, link.link);
  assert.throws(() => db.redeem(three, c3.until, solve(c3), now), /given out/);
  assert.throws(() => db.challenge(three, now), /given out/);
  assert.equal(db.status(now).remaining, 0);
  assert.deepEqual(db.challenge(one, now), link);
  assert.throws(() => db.challenge(one, expires), /ended/);
  assert.throws(() => db.redeem(one, c.until, solution, expires), /ended/);
});

test("only one funder per campaign, even across operator restarts", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "links-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const preview = account(dir, "pool");
  const release = lockCampaign(dir);
  try {
    assert.throws(() => lockCampaign(dir), /already running/);
    assert.deepEqual(account(dir, "pool"), preview);
    assert.throws(() => account(dir, "different pool"), /another pool/);
  } finally {
    release();
  }
  lockCampaign(dir)();
  assert.equal(statSync(join(dir, "account")).mode & 0o777, 0o600);
});

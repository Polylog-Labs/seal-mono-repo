import assert from "node:assert/strict";
import { test } from "node:test";
import { checkRelay } from "../../release/sepolia.ts";

const commit = "abc1234".padEnd(40, "0");
const pool = "0xabc";
const target = { chainId: "11155111", pool: "0xAbC" };
const health = { ...target, ok: true, signingPaused: false, commit: "abc1234" };
const batch = {
  slots: 16,
  operations: ["transfer", "withdraw"],
  tiers: [4, 8, 16],
  windows: [3600],
};
const info = { ...target, batch };

function replies(healthReply: unknown, infoReply: unknown): typeof fetch {
  return async (url, options) => {
    assert.equal(options?.redirect, "error");
    const body = String(url).endsWith("/health") ? healthReply : infoReply;
    if (body instanceof Error) throw body;
    return body instanceof Response ? body : Response.json(body);
  };
}

test("compare both public relayer responses to the same chain, pool and release", async () => {
  const valid = await checkRelay(commit, pool, replies(health, info));
  assert.ok(valid.health.matched && valid.info.matched);
  for (const changes of [
    { commit: "abc" },
    { commit: "def1234" },
    { pool: "0xdef" },
    { signingPaused: true },
    { ok: false },
  ]) {
    const result = await checkRelay(
      commit,
      pool,
      replies({ ...health, ...changes }, info),
    );
    assert.ok(!result.health.matched && result.info.matched);
  }
  for (const changes of [
    { chainId: 1 },
    { batch: null },
    { batch: { ...batch, windows: [] } },
    { batch: { ...batch, tiers: [4, 16] } },
    { batch: { ...batch, operations: ["withdraw"] } },
  ]) {
    const result = await checkRelay(
      commit,
      pool,
      replies(health, { ...info, ...changes }),
    );
    assert.ok(result.health.matched && !result.info.matched);
  }
});

test("preserve both HTTP outcomes without response bodies during a relayer outage", async () => {
  const both = await checkRelay(
    commit,
    pool,
    replies(
      new Response("internal details", { status: 502 }),
      new Response("internal details", { status: 503 }),
    ),
  );
  assert.deepEqual([both.health.status, both.info.status], [502, 503]);
  assert.ok(!both.health.matched && !both.info.matched);
  assert.ok(!JSON.stringify(both).includes("internal details"));
  const one = await checkRelay(
    commit,
    pool,
    replies(new Error("internal details"), info),
  );
  assert.ok(!one.health.matched && one.info.matched);
  assert.equal(one.health.status, null);
  assert.ok(!JSON.stringify(one).includes("internal details"));
});

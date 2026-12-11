import assert from "node:assert/strict";
import { test } from "node:test";
import { solverCustodyProblems } from "../../lib/solver-custody.ts";

const SOLVER = "0x00000000000000000000000000000000000050f1";
const ADAPTER = "0x00000000000000000000000000000000000000ad";
const POOL = "0x0000000000000000000000000000000000000001";
const POOL_MANAGER = "0x000000000000000000000000000000000000000a";
const TOKEN = "0x0000000000000000000000000000000000000071";

/** A chain where the solver holds nothing unless `state` says otherwise. */
function chain(state: {
  balance?: bigint;
  eth?: bigint;
  toAdapter?: bigint;
  fromPool?: bigint;
}) {
  return {
    read: async (address: string, signature: string, args: unknown[]) => {
      assert.equal(address, TOKEN);
      if (signature.includes("balanceOf")) return state.balance ?? 0n;
      const [owner, spender] = args as string[];
      if (owner === SOLVER && spender === ADAPTER) return state.toAdapter ?? 0n;
      if (owner === POOL && spender === SOLVER) return state.fromPool ?? 0n;
      return 0n;
    },
    native: async () => state.eth ?? 0n,
  };
}

const custody = (
  roles: Record<string, string> = { "pool manager": POOL_MANAGER, pool: POOL },
) => ({
  solver: SOLVER,
  adapter: ADAPTER,
  tokens: [TOKEN],
  holders: [POOL, POOL_MANAGER],
  roles,
});

test("a solver that holds nothing passes", async () => {
  const { read, native } = chain({});
  assert.deepEqual(await solverCustodyProblems(read, native, custody()), []);
});

test("balances, standing approvals and roles are each reported", async () => {
  const { read, native } = chain({
    balance: 5n,
    eth: 1n,
    toAdapter: 7n,
    fromPool: 9n,
  });
  const problems = await solverCustodyProblems(
    read,
    native,
    custody({ "pool manager": SOLVER }),
  );
  assert.equal(problems.length, 5);
  assert.match(problems.join("\n"), /is the pool manager/);
  assert.match(problems.join("\n"), /holds ETH/);
  assert.match(problems.join("\n"), /holds 5 of/);
  assert.match(
    problems.join("\n"),
    /leaves the intent adapter an allowance of 7/,
  );
  assert.match(
    problems.join("\n"),
    new RegExp(`${POOL} approves SealRouteSolver`),
  );
});

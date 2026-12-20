import { expect, it } from "vitest";
import * as utils from "ethers";
import { contractError } from "./contract-errors";
import { errorText } from "./errors";
const abi = new utils.Interface([
  "error InvalidProof()",
  "error AlreadySpent(uint256 nullifier)",
]);
it("finds the actual revert behind empty ethers data and nested wallet/provider errors", () => {
  const data = abi.encodeErrorResult("InvalidProof", []);
  for (const error of [
    { data },
    { code: "CALL_EXCEPTION", data: "0x", error: { error: { data } } },
    { error: { data: { originalError: { data } } } },
    {
      code: "SERVER_ERROR",
      body: JSON.stringify({ error: { code: 3, data } }),
    },
  ]) {
    expect(contractError(error)?.name).toBe("InvalidProof");
    expect(errorText(error)).toContain("InvalidProof");
    expect(errorText(error)).not.toContain("asset's availability");
  }
});
it("retains parameterized reverts without exposing private calldata or recursive input", () => {
  const data = abi.encodeErrorResult("AlreadySpent", [123]);
  const cyclic: Record<string, unknown> = { transaction: { data } };
  cyclic.error = cyclic;
  expect(contractError(cyclic)).toBeUndefined();
  expect(contractError({ error: { data } })?.args[0].toString()).toBe("123");
  expect(errorText({ error: { data } })).toContain("already spent");
});
it("does not describe an onchain failure as a rejected preflight", () => {
  expect(
    errorText({
      code: "CALL_EXCEPTION",
      receipt: { status: 0 },
      data: abi.encodeErrorResult("InvalidProof", []),
    }),
  ).toContain("network gas was charged");
});

it("reports RPC outages wrapped by ethers without claiming the contract rejected the read", () => {
  for (const nested of [
    { code: "TIMEOUT", message: "timeout" },
    { code: -32000, message: "block not found: 0xbc6fa8" },
    { info: { error: { code: -32000, message: "header not found" } } },
    {
      code: "SERVER_ERROR",
      body: JSON.stringify({
        error: { code: -32005, message: "rate limit exceeded" },
      }),
    },
    { cause: { code: "NETWORK_ERROR" } },
    { status: 503 },
  ]) {
    const text = errorText({
      code: "CALL_EXCEPTION",
      data: "0x",
      error: nested,
    });
    expect(text).toContain("RPCs are currently unavailable");
    expect(text).not.toContain("contract rejected");
  }
});

it("explains unavailable block state separately from a contract revert", () => {
  expect(
    errorText({
      code: "CALL_EXCEPTION",
      data: "0x",
      error: {
        code: "SERVER_ERROR",
        body: JSON.stringify({
          error: {
            code: -32602,
            message:
              "BlockOutOfRangeError: block height is 26035961 but requested was 26002366",
          },
        }),
      },
    }),
  ).toContain("RPCs are currently unavailable");
});

it("keeps real reverts and failed receipts authoritative over RPC-looking text", () => {
  expect(
    errorText({
      code: "CALL_EXCEPTION",
      data: abi.encodeErrorResult("InvalidProof", []),
      cause: { code: "TIMEOUT" },
    }),
  ).toContain("InvalidProof");
  expect(
    errorText({
      code: "CALL_EXCEPTION",
      receipt: { status: 0 },
      cause: { code: "TIMEOUT" },
    }),
  ).toContain("network gas was charged");
  expect(
    errorText({
      code: "CALL_EXCEPTION",
      data: "0x",
      error: {
        code: "SERVER_ERROR",
        error: { code: 3, message: "execution reverted" },
      },
    }),
  ).toContain("contract rejected");
});

it("does not inspect request data or recurse indefinitely while classifying outages", () => {
  const error: Record<string, unknown> = {
    code: "CALL_EXCEPTION",
    data: "0x",
    transaction: { message: "timeout" },
  };
  error.error = error;
  expect(errorText(error)).toContain("contract rejected");
});

it("explains a withdrawal that would pay less than its signed minimum", () => {
  const eth = new utils.Interface([
    "error InsufficientWithdrawal(uint256 received,uint256 required)",
  ]);
  const data = eth.encodeErrorResult("InsufficientWithdrawal", [2n, 1n]);
  expect(contractError({ data })?.name).toBe("InsufficientWithdrawal");
  const text = errorText({ code: "CALL_EXCEPTION", data });
  expect(text).toContain("(InsufficientWithdrawal)");
  expect(text).toContain("Nothing was spent");
});

it("shows a neutral message for a declined signature and drops RPC diagnostics", () => {
  const payload = { method: "personal_sign", params: ["0xdeadbeef"] };
  const error = {
    code: "ACTION_REJECTED",
    action: "signMessage",
    info: { error: { code: 4001 }, payload },
  };
  expect(errorText(error)).toBe("Signature request rejected");
  expect(
    errorText(
      new Error(
        "user rejected action (action=signMessage, info=" +
          JSON.stringify(payload) +
          ")",
      ),
    ),
  ).toBe("Signature request rejected");
  expect(
    errorText(
      new Error(
        "unexpected provider response payload=" + JSON.stringify(payload),
      ),
    ),
  ).not.toContain("deadbeef");
});

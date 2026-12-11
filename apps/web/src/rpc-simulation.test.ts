import { expect, it, vi } from "vitest";
import * as providers from "ethers";
import * as utils from "ethers";
import { simulateTransaction } from "./rpc";
import { errorText } from "./errors";

it("does not use ethers call(), which can return revert bytes as successful data", async () => {
  const provider = new providers.JsonRpcProvider("http://127.0.0.1:1");
  const call = vi.spyOn(provider, "call").mockResolvedValue("0x09bde339");
  const rejection = Object.assign(new Error("execution reverted"), {
    data: "0x09bde339",
  });
  vi.spyOn(provider, "send").mockRejectedValue(rejection);
  await expect(
    simulateTransaction(
      provider,
      { to: "0x0000000000000000000000000000000000000001", data: "0x12345678" },
      "0x0000000000000000000000000000000000000002",
    ),
  ).rejects.toBe(rejection);
  expect(call).not.toHaveBeenCalled();
  expect(errorText(rejection)).toContain("InvalidProof");
});
it("encodes a read-only simulation with the actual executor and preserves empty reverts", async () => {
  const provider = new providers.JsonRpcProvider("http://127.0.0.1:1");
  const send = vi.spyOn(provider, "send").mockResolvedValue("0x");
  const from = "0x0000000000000000000000000000000000000002";
  await simulateTransaction(
    provider,
    {
      to: from,
      value: utils.parseEther("0"),
      data: "0x12345678",
    },
    from,
  );
  expect(send).toHaveBeenCalledWith("eth_call", [
    { to: from, from, value: "0x0", data: "0x12345678" },
    "latest",
  ]);
  send.mockRejectedValue(
    Object.assign(new Error("execution reverted"), { data: "0x" }),
  );
  await expect(
    simulateTransaction(provider, { to: from }, from),
  ).rejects.toThrow("execution reverted");
});

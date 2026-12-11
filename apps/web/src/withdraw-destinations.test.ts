import { beforeEach, expect, it, vi } from "vitest";

const saveVault = vi.fn(async () => {});
vi.mock("./storage", () => ({ saveVault }));

const { rememberWithdrawDestination } = await import("./withdraw-destinations");
const { mergeWithdrawDestinations, recentWithdrawDestinations } = await import(
  "./withdraw-destination-list"
);
import type { Session } from "./types";

const address = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const session = (withdrawDestinations?: string[]) =>
  ({ vault: { withdrawDestinations } }) as unknown as Session;

const written: string[] = [];
beforeEach(() => {
  saveVault.mockClear();
  written.length = 0;
  vi.stubGlobal("localStorage", {
    length: 0,
    setItem: (key: string) => void written.push(key),
    getItem: () => null,
  });
});

it("keeps the four latest wallets in the account's vault, newest first", async () => {
  const owner = session();
  for (const n of [1, 2, 3, 4, 5])
    await rememberWithdrawDestination(owner, address(n));
  expect(owner.vault.withdrawDestinations).toEqual([5, 4, 3, 2].map(address));
  expect(saveVault).toHaveBeenCalledTimes(5);
  // Choosing one again moves it to the front; choosing the first again changes nothing.
  await rememberWithdrawDestination(owner, address(3));
  expect(recentWithdrawDestinations(owner.vault)).toEqual(
    [3, 5, 4, 2].map(address),
  );
  expect(saveVault).toHaveBeenCalledTimes(6);
  await rememberWithdrawDestination(owner, address(3));
  expect(saveVault).toHaveBeenCalledTimes(6);
  // Nothing goes to Web Storage.
  expect(written).toEqual([]);
});

it("each account sees only its own wallets", async () => {
  const one = session();
  const two = session();
  await rememberWithdrawDestination(one, address(1));
  expect(recentWithdrawDestinations(two.vault)).toEqual([]);
});

it("reads only addresses and merges two copies of the account", () => {
  expect(
    recentWithdrawDestinations({
      withdrawDestinations: ["nope", address(1), 7 as unknown as string],
    }),
  ).toEqual([address(1)]);
  expect(
    mergeWithdrawDestinations(
      [address(1), address(2)],
      [address(2), address(3), address(4), address(5)],
    ),
  ).toEqual([1, 2, 3, 4].map(address));
  expect(mergeWithdrawDestinations(undefined, undefined)).toBeUndefined();
});

it("ignores a damaged copy's list instead of throwing", () => {
  const to = "0x00000000000000000000000000000000000c0ffe";
  expect(
    mergeWithdrawDestinations([to], { 0: to } as unknown as string[]),
  ).toEqual([to]);
  expect(
    mergeWithdrawDestinations(undefined, "x" as unknown as string[]),
  ).toEqual([]);
});

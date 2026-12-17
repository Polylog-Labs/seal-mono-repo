import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import { clearAccountData, removeAccountFromDevice } from "../account-clear";
import { RemovalVerification } from "../account-removal";
import { writeFolderBackup } from "../account-folder-backup";
import { downloadAccountFile } from "../components/account/account-actions";
import { passkeySupported } from "../passkey-unlock";
import { recordBackup } from "../account-backup-status";
import type { Session } from "../types";
import { appFolder, exportFile, readAccountCopies } from "./native";
import {
  backupChoice,
  backupKeys,
  enableAutoBackup,
  forgetBackupSecret,
} from "../account-backup-keys";
import { writeAccountStorage } from "../account-storage";
import { appShell } from "./shell";
import { fetchUsdPrices } from "../prices";
import { PRICE_SOURCE_KEY } from "../price-preferences";
import { BINANCE_PRICE_URL } from "../binance-prices";

vi.mock("../private-account", () => ({
  exportAccountFile: async () => ({
    text: "encrypted fixture",
    digest: "digest",
    exportedAt: 123,
  }),
}));
vi.mock("../account-backup-status", () => ({ recordBackup: vi.fn() }));
vi.mock("../account-session", () => ({ clearUnlockSession: vi.fn() }));

const id = "0x0123456789abcdef0123456789abcdef01234567";
const other = "0x0123456789abcdef0123456789abcdef01234568";
const key = (account: string) => "seal:account-access:" + account;

function storage() {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
}

beforeEach(() => {
  vi.stubGlobal("window", { crypto, setTimeout, clearTimeout });
  vi.stubGlobal("navigator", { locks: { query: async () => ({ held: [] }) } });
  vi.stubGlobal("localStorage", storage());
  vi.stubGlobal("sessionStorage", storage());
});

afterEach(() => {
  clearMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("correlates concurrent native exports and ignores unrelated results", async () => {
  mockIPC(() => {}, { shouldMockEvents: true });
  const start = vi.fn();
  const first = exportFile("one", start);
  const second = exportFile("two", start);
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2));
  await emit("seal-export", { url: "another", status: "failed" });
  await emit("seal-export", { url: "two", status: "cancelled" });
  await emit("seal-export", { url: "one", status: "completed" });
  expect(await Promise.all([first, second])).toEqual([
    "completed",
    "cancelled",
  ]);
});

it("restores copies with either account naming scheme without mixing new accounts", async () => {
  const current = `seal-account-${id.slice(2)}-a.json`;
  const previous = `seal-account-${id.slice(2, 10)}-old.json`;
  mockIPC((command, payload) => {
    if (command === "account_copies")
      return [current, `seal-account-${other.slice(2)}-b.json`, previous];
    if (command === "account_copy_read")
      return (payload as { name: string }).name;
    throw new Error(command);
  });
  expect(await readAccountCopies(id)).toEqual([current, previous]);
});

it("keeps automatic relayer backup opt-in on native clients, with explicit preferences per account", async () => {
  const user = (address: string) =>
    ({
      address,
      vault: { access: {}, keys: { backupSecret: new Uint8Array(32) } },
    }) as unknown as Session;
  const a = user(id);
  const b = user(other);
  expect(await backupChoice(a)).toBe(appShell ? "unset" : "on");
  expect(!!(await backupKeys(a))).toBe(!appShell);
  await enableAutoBackup(a);
  expect(await backupKeys(a)).not.toBeNull();
  expect(await backupChoice(user(id))).toBe("on");
  expect(await backupChoice(b)).toBe(appShell ? "unset" : "on");
  await forgetBackupSecret(a);
  expect(await backupChoice(user(id))).toBe("off");
  expect(await backupKeys(a)).toBeNull();
});

// npm run test:apple repeats these tests with the same Vite flags as both apps.
describe.runIf(appShell)("installed app", () => {
  it("uses the public price ticker only after opt-in and skips website endpoints", async () => {
    const request = vi.fn(async () =>
      Response.json([
        {
          symbol: "ETHUSDT",
          lastPrice: "2500",
          closeTime: Date.now(),
          count: 1,
        },
      ]),
    );
    vi.stubGlobal("fetch", request);
    expect(await fetchUsdPrices(1)).toEqual({});
    expect(request).not.toHaveBeenCalled();
    localStorage.setItem(PRICE_SOURCE_KEY, "binance");
    expect((await fetchUsdPrices(1, true)).WETH?.usd).toBe(2500);
    expect(request).toHaveBeenCalledWith(
      BINANCE_PRICE_URL,
      expect.objectContaining({
        credentials: "omit",
        referrerPolicy: "no-referrer",
      }),
    );
    localStorage.setItem(PRICE_SOURCE_KEY, "onchain");
    expect(await fetchUsdPrices(1, true)).toEqual({});
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("does not treat an invalid preference as consent", async () => {
    const address = "0x" + "7".repeat(40);
    await writeAccountStorage(
      "seal:backup-choice:" + address,
      JSON.stringify({
        format: "seal-backup-choice",
        version: 1,
        enabled: "yes",
      }),
    );
    const account = {
      address,
      vault: { keys: { backupSecret: new Uint8Array(32) } },
    } as unknown as Session;
    expect(await backupKeys(account)).toBeNull();
  });

  it.each(["completed", "cancelled", "failed"])(
    "records only a completed account export (%s)",
    async (status) => {
      mockIPC(() => {}, { shouldMockEvents: true });
      const anchor = {
        href: "",
        remove: vi.fn(),
        click: () => void emit("seal-export", { url: anchor.href, status }),
      };
      vi.stubGlobal("document", {
        createElement: () => anchor,
        body: { append: vi.fn() },
      });
      const result = downloadAccountFile({ name: "Synthetic" } as Session);
      if (status === "completed") {
        await result;
        expect(recordBackup).toHaveBeenCalledOnce();
      } else {
        if (status === "cancelled")
          await expect(result).rejects.toMatchObject({ name: "AbortError" });
        else await expect(result).rejects.toThrow("Couldn’t save");
        expect(recordBackup).not.toHaveBeenCalled();
      }
      expect(anchor.remove).toHaveBeenCalledOnce();
    },
  );

  it("offers a password for a new account on an unentitled Mac while preserving earlier unlocks", async () => {
    mockIPC(() => ({ method: "Touch ID", ready: true, protected: false }));
    expect(await passkeySupported()).toBe(false);
    expect(await passkeySupported(true)).toBe(true);
  });

  it("uses the full address for a new private copy", async () => {
    const calls = vi.fn();
    mockIPC((cmd, args) => calls(cmd, args));
    await writeFolderBackup(appFolder, id, "mac", Date.now(), "encrypted");
    expect(calls).toHaveBeenCalledWith("account_copy_write", {
      name: expect.stringMatching(
        new RegExp("^seal-account-" + id.slice(2) + "-mac-"),
      ),
      text: "encrypted",
    });
  });

  it("removes only verified items, keeping ambiguous older files", async () => {
    localStorage.setItem(key(id), "first");
    localStorage.setItem(key(other), "second");
    const verification = new RemovalVerification([id]);
    vi.spyOn(verification, "consume").mockResolvedValue({
      credentials: ["first"],
      pins: ["pin-first"],
    });
    const calls = vi.fn();
    mockIPC((cmd, args) => calls(cmd, args));
    await removeAccountFromDevice(id, verification);
    expect(calls).toHaveBeenCalledWith("account_copies_forget", {
      account: id.slice(2),
      includeLegacy: false,
    });
    expect(calls).toHaveBeenCalledWith("biometric_forget", { id: "first" });
    expect(calls).toHaveBeenCalledWith("pin_forget", { id: "pin-first" });
    expect(calls).toHaveBeenCalledTimes(3);
    expect(localStorage.getItem(key(other))).toBe("second");
  });

  it("requires current verification and removes all corresponding biometric items on clear", async () => {
    const verification = new RemovalVerification([id, other]);
    const calls = vi.fn();
    mockIPC((cmd, args) => calls(cmd, args));
    await expect(clearAccountData(verification)).rejects.toThrow();
    expect(calls).not.toHaveBeenCalled();
    vi.spyOn(verification, "consume").mockResolvedValue({
      credentials: ["first", "second"],
      pins: ["pin-second"],
    });
    await clearAccountData(verification);
    expect(calls.mock.calls).toEqual([
      ["account_copies_forget", { account: null, includeLegacy: true }],
      ["biometric_forget", { id: "first" }],
      ["biometric_forget", { id: "second" }],
      ["pin_forget", { id: "pin-second" }],
    ]);
  });

  it("reports local copy removal failures before deleting the account record", async () => {
    localStorage.setItem(key(id), "present");
    const verification = new RemovalVerification([id]);
    vi.spyOn(verification, "consume").mockResolvedValue({
      credentials: ["first"],
      pins: ["pin-first"],
    });
    mockIPC(() => {
      throw new Error("Storage unavailable");
    });
    await expect(removeAccountFromDevice(id, verification)).rejects.toThrow(
      "Storage unavailable",
    );
    expect(localStorage.getItem(key(id))).toBe("present");
  });
});

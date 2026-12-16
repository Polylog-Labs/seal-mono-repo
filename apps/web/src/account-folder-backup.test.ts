import { expect, it, vi } from "vitest";
import {
  backupFolder,
  folderPermission,
  forgetBackupFolder,
  rememberBackupFolder,
  writeFolderBackup,
  type BackupFolderHandle,
} from "./account-folder-backup";

const id = "0xabcdef0123456789abcdef0123456789abcdef01";

/** A directory handle as Chrome exposes it, held in memory. */
function folder(permission: PermissionState = "granted") {
  const files = new Map<string, string>();
  let failNext = false;
  const handle = {
    kind: "directory" as const,
    name: "SEAL backups",
    files,
    failNextWrite: () => {
      failNext = true;
    },
    permission,
    async getFileHandle(name: string, options?: { create?: boolean }) {
      if (!files.has(name) && !options?.create)
        throw Object.assign(new Error("missing"), { name: "NotFoundError" });
      return {
        getFile: async () => ({ text: async () => files.get(name) ?? "" }),
        createWritable: async () => {
          let pending = "";
          return {
            write: async (data: string) => {
              if (failNext) {
                failNext = false;
                throw new Error("disk full");
              }
              pending += data;
            },
            // The browser swaps the file in only on close.
            close: async () => void files.set(name, pending),
            abort: async () => {},
          };
        },
      };
    },
    queryPermission: vi.fn(
      async (): Promise<PermissionState> => handle.permission,
    ),
    requestPermission: vi.fn(async (): Promise<PermissionState> => {
      handle.permission = "granted";
      return handle.permission;
    }),
  };
  return handle;
}

it("preserves generations from both devices, including older restored history", async () => {
  const handle = folder();
  const time = Date.UTC(2026, 0, 3);
  handle.files.set("seal-account-abcdef.json", "legacy");
  await writeFolderBackup(handle, id, "desktop", time, "newer");
  await writeFolderBackup(handle, id, "phone", time, "different");
  await writeFolderBackup(handle, id, "desktop", time - 86400000, "older");
  await writeFolderBackup(handle, id, "desktop", time, "newer");
  expect([...handle.files.values()].sort()).toEqual([
    "different",
    "legacy",
    "newer",
    "older",
  ]);
  expect(
    [...handle.files.keys()].some((name) => name.includes("phone-2026-01-03")),
  ).toBe(true);
});

it("a failed write leaves earlier generations intact", async () => {
  const handle = folder();
  await writeFolderBackup(handle, id, "desktop", 10, "good");
  handle.failNextWrite();
  await expect(
    writeFolderBackup(handle, id, "desktop", 11, "new"),
  ).rejects.toThrow("disk full");
  expect([...handle.files.values()]).toEqual(["good"]);
});
it("asks again for permission only when asked to, from a click", async () => {
  const handle = folder("prompt");
  expect(await folderPermission(handle)).toBe("prompt");
  expect(handle.requestPermission).not.toHaveBeenCalled();
  expect(await folderPermission(handle, true)).toBe("granted");
  expect(await folderPermission(handle)).toBe("granted");
  const denied = folder("denied");
  denied.requestPermission.mockResolvedValue("denied");
  expect(await folderPermission(denied, true)).toBe("denied");
});

it("remembers the chosen folder per account and forgets it", async () => {
  // Real handles are structured-cloneable; a plain record stands in for one here.
  const handle = { kind: "directory", name: "Documents" } as BackupFolderHandle;
  expect(await backupFolder(id)).toBeNull();
  await rememberBackupFolder(id, handle);
  expect((await backupFolder(id.toUpperCase().replace("0X", "0x")))?.name).toBe(
    "Documents",
  );
  await forgetBackupFolder(id);
  expect(await backupFolder(id)).toBeNull();
});

it("does not save an in-flight copy once the account has closed", async () => {
  const handle = folder("granted");
  const active = vi.fn(() => false);
  await writeFolderBackup(handle, id, "phone", Date.now(), "encrypted", active);
  expect(handle.files.size).toBe(0);
});

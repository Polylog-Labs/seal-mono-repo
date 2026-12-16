/** Folder auto-save writes a dated encrypted generation for each changed account. */
const DATABASE = "seal-account-backup-v1";
const STORE = "folders";

export type FolderPermission = "granted" | "prompt" | "denied";
interface PermissionDescriptor {
  mode: "readwrite";
}
interface WritableFile {
  write(data: string): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}
export interface BackupFileHandle {
  getFile(): Promise<{ text(): Promise<string> }>;
  createWritable(): Promise<WritableFile>;
}
export interface BackupFolderHandle {
  readonly kind: "directory";
  readonly name: string;
  getFileHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<BackupFileHandle>;
  queryPermission?(descriptor: PermissionDescriptor): Promise<PermissionState>;
  requestPermission?(
    descriptor: PermissionDescriptor,
  ): Promise<PermissionState>;
}
interface FolderRecord {
  handle: BackupFolderHandle;
  name: string;
  chosenAt: number;
  writer: string;
}
type Picker = (options: {
  id: string;
  mode: "readwrite";
  startIn?: string;
}) => Promise<BackupFolderHandle>;

const picker = () =>
  (globalThis as { showDirectoryPicker?: Picker }).showDirectoryPicker;

/**
 * Only browsers with the File System Access API, in a top-level secure page; and the SEAL app,
 * which keeps every account's copies in its own data folder (platform/native.ts `appFolder`):
 * always on, nothing to choose or download.
 */
export function folderBackupSupported() {
  if (import.meta.env.VITE_SHELL === "app") return true;
  try {
    return (
      typeof picker() === "function" &&
      globalThis.isSecureContext === true &&
      window.top === window.self
    );
  } catch {
    return false;
  }
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("Browser storage is busy."));
  });
}
async function run<T>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const request = action(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = tx.onabort = () =>
        reject(tx.error ?? new Error("Browser storage failed."));
    });
  } finally {
    db.close();
  }
}
const key = (id: string) => id.toLowerCase();

/** This install's name in the app's copies: one writer per install, as one per chosen folder. */
const APP_WRITER = "seal:app-copy-writer:v1";
async function appBackupFolder(): Promise<FolderRecord> {
  const { appFolder } = await import("./platform/native");
  let writer = localStorage.getItem(APP_WRITER);
  if (!writer) {
    writer = crypto.randomUUID();
    localStorage.setItem(APP_WRITER, writer);
  }
  return { handle: appFolder, name: appFolder.name, chosenAt: 0, writer };
}

export async function backupFolder(id: string): Promise<FolderRecord | null> {
  if (import.meta.env.VITE_SHELL === "app") return appBackupFolder();
  try {
    const record = await run<FolderRecord | undefined>("readwrite", (store) => {
      const request: IDBRequest<FolderRecord | undefined> = store.get(key(id));
      request.onsuccess = () => {
        const saved = request.result;
        if (saved?.handle && !saved.writer) {
          saved.writer = crypto.randomUUID();
          store.put(saved, key(id));
        }
      };
      return request;
    });
    return record?.handle ? record : null;
  } catch {
    return null;
  }
}
export async function rememberBackupFolder(
  id: string,
  handle: BackupFolderHandle,
) {
  const record: FolderRecord = {
    handle,
    name: handle.name,
    chosenAt: Date.now(),
    writer: crypto.randomUUID(),
  };
  await run("readwrite", (store) => store.put(record, key(id)));
  return record;
}
/**
 * Stops saving `id` to its chosen web folder. The app removes its own
 * generations only during verified account removal (account-clear.ts).
 */
export async function forgetBackupFolder(id: string) {
  if (import.meta.env.VITE_SHELL === "app") return;
  await run("readwrite", (store) => store.delete(key(id)));
}

/** Opens the folder picker. Must run from a click or key press. */
export async function chooseBackupFolder(id: string) {
  const show = picker();
  if (!show) throw new Error("This browser can’t save to a folder.");
  const handle = await show({
    id: "seal-backup",
    mode: "readwrite",
    startIn: "documents",
  });
  return rememberBackupFolder(id, handle);
}

/**
 * Whether the app may write there now. After a reload some browsers ask
 * again; `request` (from a click) shows that prompt.
 */
export async function folderPermission(
  handle: BackupFolderHandle,
  request = false,
): Promise<FolderPermission> {
  const descriptor: PermissionDescriptor = { mode: "readwrite" };
  try {
    const state = request
      ? await handle.requestPermission?.(descriptor)
      : await handle.queryPermission?.(descriptor);
    return state === "granted" || state === undefined
      ? "granted"
      : state === "prompt"
        ? "prompt"
        : "denied";
  } catch {
    return request ? "denied" : "prompt";
  }
}

async function writeFile(handle: BackupFileHandle, text: string) {
  const writable = await handle.createWritable();
  try {
    await writable.write(text);
    await writable.close();
  } catch (error) {
    await writable.abort?.().catch(() => {});
    throw error;
  }
}

/** A generation is named by its encrypted contents. A stale tab, a restored device
 * or a backwards clock cannot replace another snapshot. A retry is idempotent. */
export async function writeFolderBackup(
  handle: BackupFolderHandle,
  id: string,
  writer: string,
  exportedAt: number,
  text: string,
  active: () => boolean = () => true,
) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  const digest = Array.from(new Uint8Array(hash), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  const time = new Date(exportedAt).toISOString().replaceAll(":", "-");
  // Within the private app directory, keep accounts distinct even when their first four bytes match.
  const account = (
    import.meta.env.VITE_SHELL === "app" ? id.slice(2) : id.slice(2, 10)
  ).toLowerCase();
  const name = `seal-account-${account}-${writer}-${time}-${digest}.json`;
  const file = await handle.getFileHandle(name, { create: true });
  const saved = await (await file.getFile()).text();
  if (saved === text) return;
  if (saved)
    throw new Error("The backup generation already contains different data.");
  if (active()) await writeFile(file, text);
}

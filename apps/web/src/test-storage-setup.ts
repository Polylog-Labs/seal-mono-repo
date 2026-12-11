import { beforeEach, vi } from "vitest";
import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
import { initializeAccountStorage } from "./account-storage";
beforeEach(async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  vi.stubGlobal("IDBObjectStore", IDBObjectStore);
  await initializeAccountStorage();
});

// Unit tests use the release WASM from disk. The browser exercises the HTTP loader on the fork.
vi.mock("./stark-prover", async (importOriginal) => {
  const original = await importOriginal<typeof import("./stark-prover")>();
  let runtime: Promise<import("./stark-prover").StarkHelpers> | undefined;
  async function loadLocalRuntime() {
    const { readFile } = await import("node:fs/promises");
    const { URL } = await import("node:url");
    const release = new URL("../../../releases/prover/seal-wasm/pkg/", import.meta.url);
    const seal = await import(/* @vite-ignore */ new URL("seal_wasm.js", release).href);
    seal.initSync({ module: await readFile(new URL("seal_wasm_bg.wasm", release)) });
    return seal;
  }
  return { ...original, loadHelpers: () => (runtime ??= loadLocalRuntime()) };
});

import { openNoteMemo } from "@seal-pool/sdk/stark";

/**
 * Opens memos with a viewing key, off the page's thread (`memo-open.ts`): one X-Wing
 * decapsulation each, a few milliseconds apiece, which a restore does for every memo of the pool.
 * The key is used for one request and wiped.
 */
self.onmessage = ({
  data,
}: MessageEvent<{
  id: number;
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  chainId: string;
  pool: string;
  memos: string[];
}>) => {
  const viewing = { publicKey: data.publicKey, secretKey: data.secretKey };
  try {
    const notes = data.memos.map((memo) =>
      openNoteMemo(viewing, BigInt(data.chainId), data.pool, memo),
    );
    self.postMessage({ id: data.id, notes });
  } catch (error) {
    self.postMessage({
      id: data.id,
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    data.secretKey.fill(0);
  }
};

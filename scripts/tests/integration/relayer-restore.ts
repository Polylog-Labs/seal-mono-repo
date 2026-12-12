import assert from "node:assert/strict";
import { keccak256 } from "ethers";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { startLocalIntentService } from "../../dev/local-intent-service.ts";
import { startLocalPostgres } from "../../lib/local-postgres.ts";

/** The app fork owns both clusters and the executor. Only the database changes on restart. */
export async function rehearseRelayerRestore(
  service: Awaited<ReturnType<typeof startLocalIntentService>>,
  directory: string,
) {
  const source = service.database;
  const archive = join(directory, "relayer-test.dump");
  const result = await source.sql(
    "SELECT encode(memo_hash, 'hex') FROM seal_delivery.memos ORDER BY memo_hash",
  );
  const hashes = result.trim().split(/\s+/).filter(Boolean);
  assert(
    hashes.length > 0,
    "The browser run must deposit memos in the relayer database",
  );
  const verifyMemos = async () => {
    for (const hex of hashes) {
      assert.match(hex, /^[0-9a-f]{64}$/);
      const hash = "0x" + hex;
      const response = await fetch(service.url + "/memos/" + hash, {
        signal: AbortSignal.timeout(10_000),
      });
      assert.equal(response.status, 200, "Wallet memo unavailable");
      assert.equal(
        keccak256(new Uint8Array(await response.arrayBuffer())),
        hash,
      );
    }
  };
  await verifyMemos();
  const recovered = await startLocalPostgres(
    join(directory, "restored-postgres"),
  );
  try {
    await service.restart({
      restore: async () => {
        await source.dump(archive);
        await recovered.restore(archive);
        return recovered;
      },
    });
    await verifyMemos();
    console.log(
      `Verified ${hashes.length} wallet memos through the restored Rust service.`,
    );
  } catch (error) {
    if (service.database !== recovered) await recovered.stop();
    throw error;
  } finally {
    await rm(archive, { force: true });
  }
}

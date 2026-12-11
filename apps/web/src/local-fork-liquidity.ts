import { Contract } from "ethers";

/** Warm Anvil's read cache without changing pool storage. A cold swap otherwise
 * fetches each initialized tick's storage sequentially from the upstream RPC. */
export async function warmLocalForkLiquidity(
  pool: Contract,
  currentTick: number,
  target: bigint,
) {
  const spacing: number = await pool.tickSpacing();
  const targetTick = Math.floor(
    (2 * Math.log(Number(target) / 2 ** 96)) / Math.log(1.0001),
  );
  const first = Math.floor(
    (Math.min(currentTick, targetTick) - 2) / spacing / 256,
  );
  const last = Math.floor(
    (Math.max(currentTick, targetTick) + 2) / spacing / 256,
  );
  const words = Array.from({ length: last - first + 1 }, (_, i) => first + i);
  // Bound concurrency so this also works with public upstream RPC rate limits.
  const ticks: number[] = [];
  await concurrent(words, async (word) => {
    const bitmap: bigint = await pool.tickBitmap(word);
    for (let bit = 0; bit < 256; bit++) {
      if ((bitmap & (1n << BigInt(bit))) === 0n) continue;
      const tick = (word * 256 + bit) * spacing;
      if (
        tick >= Math.min(currentTick, targetTick) - spacing &&
        tick <= Math.max(currentTick, targetTick) + spacing
      )
        ticks.push(tick);
    }
  });
  await concurrent(ticks, async (tick) => {
    await pool.ticks(tick);
  });
}

async function concurrent<T>(items: T[], run: (item: T) => Promise<void>) {
  let next = 0;
  let failure: unknown;
  await Promise.all(
    Array.from({ length: Math.min(2, items.length) }, async () => {
      try {
        while (next < items.length && !failure) await run(items[next++]);
      } catch (error) {
        failure = error;
      }
    }),
  );
  if (failure) throw failure;
}

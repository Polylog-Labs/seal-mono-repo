import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  readSealArtifact,
  readSealCreation,
  sealAbiJson,
} from "../../lib/seal-artifacts.ts";

test("the deployment and SDK select the same via-IR build across Forge profiles", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "seal-profiles-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "seal-pool/packages/contracts/out/SealPool.sol");
  await mkdir(dir, { recursive: true });
  for (const [name, viaIR, runs] of [
    ["default", false, 10000],
    ["hbs", true, 833],
    ["stage", true, 500],
  ] as const) {
    await writeFile(
      join(dir, `SealPool.${name}.json`),
      JSON.stringify({
        ast: { absolutePath: "src/contracts/seal/pool/SealPool.sol" },
        metadata: { settings: { viaIR, optimizer: { runs } } },
        abi: [{ name }],
        bytecode: { object: "0x" + runs.toString(16).padStart(4, "0") },
      }),
    );
  }
  const creation = await readSealCreation(root, "SealPool");
  assert.equal(creation.bytecode.object, "0x0341");
  assert.deepEqual(JSON.parse(await sealAbiJson(root, "SealPool")), [
    { name: "hbs" },
  ]);
  const exact = await readSealArtifact(root, "SealPool", "pool/SealPool.sol");
  assert.deepEqual(exact, creation);
  await assert.rejects(
    readSealArtifact(root, "SealPool", "other/SealPool.sol"),
    /Missing/,
  );

  await writeFile(
    join(dir, "SealPool.stage.json"),
    JSON.stringify({
      ...creation,
      ast: { absolutePath: "src/contracts/seal/other/SealPool.sol" },
    }),
  );
  await assert.rejects(
    readSealCreation(root, "SealPool"),
    /Multiple sources for SealPool/,
  );
  assert.deepEqual(
    await readSealArtifact(root, "SealPool", "pool/SealPool.sol"),
    creation,
  );
});

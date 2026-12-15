import { createHash } from "node:crypto";
import type { Page, Route } from "@playwright/test";
import mock from "../../test-support/fork-deployment.ts";
import { testXWingKey } from "../../test-support/xwing-key";
import { accountCatalog, emptySealPool, rpcUrl } from "./seal-pool";

/**
 * Automatic backup end to end, with keys from the recovery words and an in-memory relayer that
 * applies the same write rule as the Rust store. Never reaches a real relayer or chain.
 */
const relayer = "https://relay.example.test";
type Slot =
  | { state: "stored"; data: string; signature: string; erase: string }
  | { state: "erased"; token: string };
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest();

/** A write's slot ID from its Lamport signature, as the Rust store recomputes it. */
function signedSlot(
  id: string,
  write: { data: string; signature: string; erase: string },
) {
  const data = Buffer.from(write.data, "base64");
  const message = sha(
    Buffer.concat([
      Buffer.from("seal.backup.v2|write"),
      Buffer.from(id, "hex"),
      Buffer.from(write.erase, "hex"),
      sha(data),
    ]),
  );
  const signature = Buffer.from(write.signature, "base64");
  if (signature.length !== 16_384) return "";
  const publics = Buffer.alloc(512 * 32);
  for (let j = 0; j < 256; j++) {
    const bit = (message[j >> 3] >> (7 - (j & 7))) & 1;
    sha(signature.subarray(j * 64, j * 64 + 32)).copy(
      publics,
      (2 * j + bit) * 32,
    );
    signature.copy(publics, (2 * j + 1 - bit) * 32, j * 64 + 32, j * 64 + 64);
  }
  return sha(publics).toString("hex");
}

export function fakeRelayer() {
  const slots = new Map<string, Slot>();
  const writes: { slot: string }[] = [];
  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type, x-seal-work",
    "access-control-allow-methods": "GET, POST, OPTIONS",
  };
  const reply = (route: Route, status: number, json: unknown) =>
    route.fulfill({ status, json, headers: cors });
  async function handle(route: Route) {
    const request = route.request();
    if (request.method() === "OPTIONS")
      return route.fulfill({ status: 204, headers: cors });
    // The relayer serves backups under /archive/backup/ and /backup/ alike.
    const path = new URL(request.url()).pathname.replace(
      /^\/archive(?=\/backup\/)/,
      "",
    );
    if (path === "/backup/info")
      return reply(route, 200, {
        format: "seal-backup-v2",
        bucket: 1_048_576,
        peers: [],
        readable: true,
        writable: true,
      });
    const match = path.match(/^\/backup\/([0-9a-f]{64})(\/erase)?$/);
    if (!match) return reply(route, 404, { error: "Not here" });
    const [, slot, erase] = match;
    const held = slots.get(slot);
    if (request.method() === "GET") {
      if (!held) return reply(route, 404, { error: "No backup here" });
      return reply(route, 200, { format: "seal-backup-v2", id: slot, ...held });
    }
    if (erase) {
      const { token } = request.postDataJSON();
      if (!held) return reply(route, 404, {});
      if (held.state === "stored") {
        if (sha(Buffer.from(token, "hex")).toString("hex") !== held.erase)
          return reply(route, 403, {});
        slots.set(slot, { state: "erased", token });
      }
      return reply(route, 200, { erased: true });
    }
    const write = request.postDataJSON();
    if (Buffer.from(write.data, "base64").length !== 1_048_576)
      return reply(route, 400, { error: "Backup size is not the bucket" });
    if (signedSlot(slot, write) !== slot)
      return reply(route, 403, { error: "Not signed by this slot's key" });
    if (held)
      return held.state === "stored" && held.data === write.data
        ? reply(route, 200, { stored: true })
        : reply(route, 409, { error: "This slot holds another copy" });
    writes.push({ slot });
    slots.set(slot, { state: "stored", ...write });
    return reply(route, 200, { stored: true });
  }
  return { slots, writes, handle };
}

export async function installBackupRelayer(
  page: Page,
  store: ReturnType<typeof fakeRelayer>,
) {
  await page.route(`${relayer}/**`, store.handle);
  const deployment = {
    ...mock,
    rpcUrl,
    rpcFallbacks: [],
    relayerUrl: relayer,
    relayerTransport: "private-queue",
    relayerSubmissionKey: testXWingKey("11"),
  };
  await page.route(accountCatalog, (route) =>
    route.fulfill({
      json: {
        kind: "seal-deployments",
        version: 1,
        defaultDeploymentId: deployment.deploymentId,
        deployments: [deployment],
      },
    }),
  );
  await emptySealPool(page, mock);
}

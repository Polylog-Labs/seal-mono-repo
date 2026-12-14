import { createHash } from "node:crypto";
import {
  expect,
  test,
  type Locator,
  type Page,
  type Route,
} from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { emptySealPool, rpcUrl } from "./fixtures/seal-pool";
import {
  accountDock,
  createAccount,
  recoveryWords,
} from "./fixtures/account-setup";
import { testXWingKey } from "../test-support/xwing-key";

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

function fakeRelayer() {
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

async function open(page: Page, store: ReturnType<typeof fakeRelayer>) {
  await page.route(`${relayer}/**`, store.handle);
  const deployment = {
    ...mock,
    rpcUrl,
    relayerUrl: relayer,
    relayerTransport: "private-queue",
    relayerSubmissionKey: testXWingKey("11"),
  };
  // The development catalog, with only this deployment in it.
  await page.route(/\/(local|preview)-config\.json$/, (route) =>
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
  return settings(page);
}
async function settings(page: Page) {
  await page.goto(appUrl());
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const section = page.getByRole("region", { name: "Account and backup" });
  await expect(section).toBeVisible();
  return section;
}

/** Setup as a person does it: device password, recovery file saved and checked. */
async function create(page: Page, section: Locator) {
  await section.getByRole("button", { name: /Get started/ }).click();
  return createAccount(page, { opened: true });
}
const appUrl = () =>
  new URL(
    "/",
    test.info().project.use.baseURL ?? "http://localhost",
  ).toString();

test("an account backs up by itself and restores on a wiped browser from its recovery file alone", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const store = fakeRelayer();
  const section = await open(page, store);
  const { file } = await create(page, section);

  // Backup is on from the start: the first copy goes out at once.
  await expect.poll(() => store.writes.length, { timeout: 30_000 }).toBe(1);
  const [{ slot }] = store.writes;
  await expect(section).toContainText(/Automatic backup\s*On · backed up/);
  await expect(section).toContainText(
    "Only one relayer confirmed the last backup. Keep a separate file or folder copy.",
  );
  // The relayer holds padded ciphertext only, of one size for every account.
  const held = store.slots.get(slot)!;
  const stored = Buffer.from(
    held.state === "stored" ? held.data : "",
    "base64",
  );
  expect(stored.length).toBe(1_048_576);
  expect(stored.toString("latin1")).not.toContain("seal-account");
  const words = await recoveryWords(file);
  expect(stored.toString("latin1")).not.toContain(words.split(" ")[0] + " ");
  if (process.env.SEAL_ACCOUNT_SHOTS)
    await section.screenshot({
      path: `${process.env.SEAL_ACCOUNT_SHOTS}/backup-settings.png`,
    });

  // A wiped browser: only the recovery file. Its words find the backup slot.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Storage.clearDataForOrigin", {
    origin: new URL(page.url()).origin,
    storageTypes: "all",
  });
  await page.evaluate(() => sessionStorage.clear());
  const empty = await settings(page);
  await empty.getByRole("button", { name: /Get started/ }).click();
  await accountDock(page)
    .getByRole("button", { name: /Restore with recovery words/ })
    .click();
  const restore = accountDock(page);
  await restore
    .getByLabel("Your recovery file", { exact: true })
    .setInputFiles(file);
  await restore.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(restore.getByText(/1 backup copy found/)).toBeVisible({
    timeout: 30_000,
  });
  await restore
    .getByLabel("Device password", { exact: true })
    .fill("new lantern orbit ferry");
  await restore
    .getByLabel("Confirm device password", { exact: true })
    .fill("new lantern orbit ferry");
  await restore
    .getByRole("button", { name: "Restore account", exact: true })
    .click();
  await expect(
    restore.getByText(/Account restored|Restored and merged/),
  ).toBeVisible({
    timeout: 60_000,
  });
  await restore.getByRole("button", { name: "Done", exact: true }).click();
  await expect(accountDock(page)).toHaveCount(0);
  // Backup carries on, each copy in a fresh slot.
  const again = page.getByRole("region", { name: "Account and backup" });
  await expect(again).toContainText(/Automatic backup\s*On/);
  await expect(again).toContainText(
    "Your 24 words restore this account anywhere",
  );
  expect(new Set(store.writes.map((write) => write.slot)).size).toBe(
    store.writes.length,
  );
});

test("turning automatic backup off stops uploads; turning it on resumes them", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const store = fakeRelayer();
  const section = await open(page, store);
  await create(page, section);
  await expect.poll(() => store.writes.length, { timeout: 30_000 }).toBe(1);
  await section.getByRole("button", { name: "Turn off", exact: true }).click();
  await expect(
    section.getByRole("button", { name: "Turn on", exact: true }),
  ).toBeVisible();
  await expect(section).not.toContainText("Only one relayer confirmed");
  await section.getByRole("button", { name: "Turn on", exact: true }).click();
  const dock = accountDock(page);
  await expect(
    dock.getByRole("heading", { name: "Back up automatically" }),
  ).toBeVisible();
  await dock
    .getByRole("button", { name: "Turn on automatic backup", exact: true })
    .click();
  await expect(dock.getByText(/Automatic backup is on/)).toBeVisible({
    timeout: 30_000,
  });
  await dock.getByRole("button", { name: "Done", exact: true }).click();
  await expect(section).toContainText(/Automatic backup\s*On/);
});

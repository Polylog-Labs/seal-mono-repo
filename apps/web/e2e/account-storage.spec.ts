import { expect, test } from "./fixtures/test";
import config from "../test-support/sepolia-config.json" with { type: "json" };

test("a deposit recovery save survives a full Web Storage quota and reload", async ({
  page,
}) => {
  test.setTimeout(120000);
  await page.goto("/sandbox");
  const seeded = await page.evaluate(async (config) => {
    const { accountAccessFixture } = await import(
      /* @vite-ignore */ "/e2e/fixtures/account-access.ts"
    );
    const access = ((window as any).access =
      await accountAccessFixture(config));
    const identity = await access.enroll();
    access.close();
    // Account ciphertext lives only in IndexedDB; Web Storage holds just a
    // small location marker, so a full Web Storage quota must not block saves.
    let quota = "";
    for (let i = 0; i < 1024; i++) {
      try {
        localStorage.setItem(`quota-fill-${i}`, "x".repeat(65536));
      } catch (error) {
        quota = (error as DOMException).name;
        break;
      }
    }
    return { identity, quota, key: access.storageKey };
  }, config);
  expect(seeded.quota).toBe("QuotaExceededError");
  expect(
    (await page.evaluate(() => (window as any).access.open())).identity,
  ).toBe(seeded.identity);
  const bytes = await page.evaluate(() =>
    (window as any).access.saveDepositDraft(),
  );
  // About 3 MB (10,000 notes, the most an account file holds): far more than the full Web
  // Storage has room for.
  expect(bytes).toBeGreaterThan(2_000_000);
  const saved = await page.evaluate(async () => {
    const access = (window as any).access;
    const vault = await access.decrypt();
    const { exportAccountFile, readAccountFile } = await import(
      /* @vite-ignore */ "/src/private-account.ts"
    );
    // The account file opens with the vault key the recovery words derive.
    const session = access.session();
    const { text } = await exportAccountFile(session);
    const { document } = await readAccountFile(text, session.encryptionKey);
    access.close();
    return {
      notes: vault.sealWallet.notes.length,
      deposit: vault.sealWallet.notes[0].cm,
      networks: document.pools.map(
        (entry: { chainId: string; state: { notes: unknown[] } }) => [
          entry.chainId,
          entry.state.notes.length,
        ],
      ),
    };
  });
  expect(saved.notes).toBe(10_000);
  // The account file holds this pool's notes, all of them.
  expect(saved.networks).toEqual([[String(config.chainId), 10_000]]);
  await page.reload();
  const restored = await page.evaluate(
    async ({ config, seeded, deposit }) => {
      const { unlockPrivateAccount } = await import(
        /* @vite-ignore */ "/src/private-account.ts"
      );
      const { FIXTURE_PASSWORD } = await import(
        /* @vite-ignore */ "/e2e/fixtures/account-access.ts"
      );
      const { initializeAccountStorage, readAccountStorage, accountDataKey } =
        await import(/* @vite-ignore */ "/src/account-storage.ts");
      await initializeAccountStorage();
      const { session, vaultKey } = await unlockPrivateAccount(
        config,
        seeded.key.slice(-42),
        { password: FIXTURE_PASSWORD },
      );
      vaultKey.fill(0);
      const result = {
        identity: session.vault.keys.spendKeyHash.toString(),
        // The deposit's note, with the opening that spends it.
        opening: session.vault.sealWallet.notes.find(
          (note: { cm: string }) => note.cm === deposit,
        )?.blind,
        bytes: (await readAccountStorage(session.storageKey)).length,
        localBytes: localStorage.getItem(session.storageKey)?.length,
        key: accountDataKey(session.storageKey),
      };
      session.releaseLock?.();
      return result;
    },
    { config, seeded, deposit: saved.deposit },
  );
  expect(restored.identity).toBe(seeded.identity);
  expect(restored.opening).toEqual([1, 2, 3, 4, 5, 6, 1]);
  expect(restored.bytes).toBeGreaterThan(2_000_000);
  expect(restored.localBytes).toBeLessThan(500);
  expect(restored.key).not.toContain(":v1:");
});

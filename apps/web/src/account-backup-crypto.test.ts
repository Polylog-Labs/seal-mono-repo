import { createHash, createHmac, hkdfSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  BACKUP_BUCKET,
  BackupDamagedError,
  BackupTooLargeError,
  MAX_BACKUP_FILE,
  SIGNATURE_BYTES,
  backupBase64,
  backupFromBase64,
  deriveBackupKeys,
  openBackup,
  sealBackup,
  signatureId,
  signedWrite,
  writeMessage,
} from "./account-backup-crypto";

const prf = (byte: number) => new Uint8Array(32).fill(byte);
const label = (text: string) => Buffer.from(text, "utf8");
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest();
/** The derivation as documented, with Node's own HKDF, HMAC and SHA-256. */
function reference(secret: Uint8Array) {
  const b = (info: string) =>
    Buffer.from(
      hkdfSync("sha256", secret, label("seal.backup.v2"), label(info), 32),
    );
  const sign = b("seal.backup.v2|sign");
  const erase = b("seal.backup.v2|erase");
  const slot = (i: number) => {
    const w = Buffer.from(
      hkdfSync(
        "sha256",
        sign,
        Buffer.alloc(0),
        label(`seal.backup.v2|slot|${i}`),
        32,
      ),
    );
    const publics = Array.from({ length: 512 }, (_, k) =>
      sha(
        createHmac("sha256", w)
          .update(Buffer.from([k >> 8, k & 0xff]))
          .digest(),
      ),
    );
    return sha(Buffer.concat(publics)).toString("hex");
  };
  const token = (i: number) =>
    Buffer.from(
      hkdfSync(
        "sha256",
        erase,
        Buffer.alloc(0),
        label(`seal.backup.v2|erase|${i}`),
        32,
      ),
    ).toString("hex");
  return { slot, token };
}

/**
 * Shared with intent-service-rs (storage/backup.rs, `slot_ids_match_the_app`): the slot IDs of
 * the backup secret 0x07 × 32. A change here is a different backup for every account.
 */
const VECTOR = {
  0: "fc03b47fdfed2b7037b5b2c3749be387bf1e2df4ebf1648cc13da7e266d1e9f6",
  1: "b805df4c406a943e6ab32ee973ff51bf43e4ba413e94b5d3d35bd219f30c16e7",
};

describe("backup key derivation", () => {
  it("is deterministic per secret, fresh per slot, and matches the documented chain", async () => {
    const a = await deriveBackupKeys(prf(1));
    const again = await deriveBackupKeys(prf(1));
    const b = await deriveBackupKeys(prf(2));
    const expected = reference(prf(1));
    const slots = await Promise.all([0, 1, 2, 255].map((i) => a.slot(i)));
    expect(new Set(slots).size).toBe(4);
    for (const [n, i] of [0, 1, 2, 255].entries()) {
      expect(slots[n]).toMatch(/^[0-9a-f]{64}$/);
      expect(slots[n]).toBe(expected.slot(i));
      expect(await again.slot(i)).toBe(slots[n]);
      expect(await b.slot(i)).not.toBe(slots[n]);
      expect(await a.eraseToken(i)).toBe(expected.token(i));
    }
    const key = await a.slotKey(3);
    expect(key.erase).toBe(
      sha(Buffer.from(key.eraseToken, "hex")).toString("hex"),
    );
    key.wipe();
    expect(a.key.extractable).toBe(false);
    await expect(deriveBackupKeys(new Uint8Array(31))).rejects.toThrow();
    await expect(a.slot(-1)).rejects.toThrow();
    await expect(a.slot(2 ** 53)).rejects.toThrow();
  });

  it("matches the relayer's vector", async () => {
    const keys = await deriveBackupKeys(prf(7));
    expect({ 0: await keys.slot(0), 1: await keys.slot(1) }).toEqual(VECTOR);
  });
});

describe("one-time write keys", () => {
  it("sign once, and the signature proves the slot ID for that message only", async () => {
    const keys = await deriveBackupKeys(prf(3));
    const slot = await keys.slotKey(5);
    const data = new Uint8Array(64).fill(9);
    const message = writeMessage(slot.id, slot.erase, data);
    const signature = slot.sign(message);
    expect(signature.length).toBe(SIGNATURE_BYTES);
    expect(signatureId(message, signature)).toBe(slot.id);
    // Never twice with the same key in one write.
    expect(() => slot.sign(message)).toThrow();
    // Another message, another erase commitment, other data or a changed signature: another ID.
    const other = writeMessage(slot.id, slot.erase, new Uint8Array(64).fill(8));
    expect(signatureId(other, signature)).not.toBe(slot.id);
    const otherErase = writeMessage(slot.id, "00".repeat(32), data);
    expect(signatureId(otherErase, signature)).not.toBe(slot.id);
    for (const offset of [0, 31, 32, 63, 16_383]) {
      const changed = signature.slice();
      changed[offset] ^= 1;
      expect(signatureId(message, changed)).not.toBe(slot.id);
    }
    // Another slot's key can't sign for this one: nobody else fills a slot first.
    const squatter = await (await deriveBackupKeys(prf(4))).slotKey(5);
    expect(signatureId(message, squatter.sign(message))).not.toBe(slot.id);
    slot.wipe();
    squatter.wipe();
  });
});

describe("backup envelope", () => {
  it("round-trips the account file in one fixed size, whatever its length", async () => {
    const keys = await deriveBackupKeys(prf(1));
    const slot = { index: 4, id: await keys.slot(4) };
    const sizes = new Set<number>();
    for (const text of ["{}", "x".repeat(70_000), "é".repeat(400_000)]) {
      const blob = await sealBackup(keys, slot, text, 1_700_000_000_123);
      sizes.add(blob.length);
      expect(await openBackup(keys, slot, blob)).toEqual({
        text,
        savedAt: 1_700_000_000_123,
      });
    }
    expect([...sizes]).toEqual([BACKUP_BUCKET]);
    await expect(
      sealBackup(keys, slot, "x".repeat(MAX_BACKUP_FILE + 1)),
    ).rejects.toThrow(BackupTooLargeError);
    expect(
      (await sealBackup(keys, slot, "x".repeat(MAX_BACKUP_FILE))).length,
    ).toBe(BACKUP_BUCKET);
  });

  it("opens only with the same words and slot, untampered", async () => {
    const keys = await deriveBackupKeys(prf(1));
    const slot = { index: 2, id: await keys.slot(2) };
    const blob = await sealBackup(keys, slot, "account file");
    const other = await deriveBackupKeys(prf(2));
    await expect(openBackup(other, slot, blob)).rejects.toThrow(
      BackupDamagedError,
    );
    // Moved to another slot (another ID or another number): it doesn't open there.
    await expect(
      openBackup(keys, { index: 3, id: await keys.slot(3) }, blob),
    ).rejects.toThrow(BackupDamagedError);
    await expect(
      openBackup(keys, { index: 3, id: slot.id }, blob),
    ).rejects.toThrow(BackupDamagedError);
    for (const offset of [0, 1, 13, BACKUP_BUCKET - 1]) {
      const changed = blob.slice();
      changed[offset] ^= 1;
      await expect(openBackup(keys, slot, changed)).rejects.toThrow(
        BackupDamagedError,
      );
    }
    await expect(openBackup(keys, slot, blob.slice(1))).rejects.toThrow(
      BackupDamagedError,
    );
  });

  it("makes a signed write the relayer can check", async () => {
    const keys = await deriveBackupKeys(prf(1));
    const write = await signedWrite(keys, 9, "account file", 5);
    expect(write).toMatchObject({ index: 9, id: await keys.slot(9) });
    const body = JSON.parse(write.body);
    expect(Object.keys(body).sort()).toEqual(["data", "erase", "signature"]);
    const data = backupFromBase64(body.data);
    expect(data.length).toBe(BACKUP_BUCKET);
    expect(
      signatureId(
        writeMessage(write.id, body.erase, data),
        backupFromBase64(body.signature),
      ),
    ).toBe(write.id);
    expect(await openBackup(keys, write, data)).toEqual({
      text: "account file",
      savedAt: 5,
    });
  });

  it("uses the relayer's base64", () => {
    const bytes = Uint8Array.from({ length: 70_000 }, (_, i) => i % 256);
    const text = backupBase64(bytes);
    expect(text).toBe(Buffer.from(bytes).toString("base64"));
    expect(backupFromBase64(text)).toEqual(bytes);
    for (const bad of ["Zm8", "Zm-v", "Zm8 ", 7 as unknown as string])
      expect(() => backupFromBase64(bad)).toThrow(BackupDamagedError);
  });
});

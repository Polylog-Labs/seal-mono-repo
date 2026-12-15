import { createHash, createHmac, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, existsSync, linkSync, unlinkSync } from "node:fs";
import {
  isAsset,
  lifetime,
  maxBits,
  minBits,
  parts,
  passes,
  puzzle,
  type Challenge,
  type Campaign,
} from "../work.ts";

export const wallet = "https://app.sealpool.app/";
export type Metadata = Omit<Campaign, "remaining">;
export interface Ticket {
  commitment: string;
  code: string;
}

export function publish(path: string, meta: Metadata, tickets: Ticket[]) {
  if (
    tickets.length !== meta.count ||
    !tickets.length ||
    tickets.length > 50 ||
    existsSync(path)
  )
    throw new Error("A complete, unpublished campaign is required");
  const temp = path + "." + randomBytes(8).toString("hex");
  const db = new DatabaseSync(temp);
  try {
    chmodSync(temp, 0o600);
    db.exec(`
      CREATE TABLE campaign(id TEXT PRIMARY KEY, asset TEXT NOT NULL CHECK(asset IN ('USDC','USDT')), amount TEXT, expires INTEGER, secret BLOB NOT NULL) STRICT;
      CREATE TABLE tickets(commitment TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, receipt TEXT UNIQUE) STRICT;
      BEGIN IMMEDIATE;`);
    db.prepare("INSERT INTO campaign VALUES (?, ?, ?, ?, ?)").run(
      meta.id,
      meta.asset,
      meta.amount,
      meta.expires,
      randomBytes(32),
    );
    const insert = db.prepare(
      "INSERT INTO tickets(commitment,code) VALUES (?,?)",
    );
    for (const { commitment, code } of tickets) insert.run(commitment, code);
    db.exec("COMMIT");
    db.close();
    // A restart must never replace a database that could already have issued tickets.
    linkSync(temp, path);
  } finally {
    if (db.isOpen) db.close();
    unlinkSync(temp);
  }
}

export class Problem extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const invalid = () =>
  new Problem(400, "Request a new challenge and try again.");
function receipt(token: unknown) {
  if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token))
    throw invalid();
  return createHash("sha256").update(token).digest("hex");
}

export class Inventory {
  private db: DatabaseSync;
  private bits: number;
  private meta: Metadata;
  private secret: Uint8Array;
  constructor(path: string, bits: number) {
    if (
      !Number.isInteger(bits) ||
      bits < minBits ||
      bits > maxBits ||
      !existsSync(path)
    )
      throw new Error("Check inventory file and difficulty");
    this.bits = bits;
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA busy_timeout=5000");
    const row = this.db.prepare("SELECT * FROM campaign").get()!;
    const { count } = this.db
      .prepare("SELECT count(*) AS count FROM tickets")
      .get()!;
    if (!isAsset(row.asset))
      throw new Error("Expected a Sepolia USDC or USDT campaign");
    this.meta = {
      asset: row.asset,
      id: String(row.id),
      count: Number(count),
      amount: String(row.amount),
      expires: Number(row.expires),
    };
    this.secret = row.secret as Uint8Array;
  }
  close() {
    this.db.close();
  }
  status(now: number): Campaign {
    const { n } = this.db
      .prepare("SELECT count(*) AS n FROM tickets WHERE receipt IS NULL")
      .get()!;
    return { ...this.meta, remaining: this.meta.expires > now ? Number(n) : 0 };
  }
  private active(now: number) {
    if (now >= this.meta.expires)
      throw new Problem(410, "This test has ended.");
  }
  private sign(id: string, until: number) {
    return createHmac("sha256", this.secret)
      .update(JSON.stringify([this.meta.id, id, until, this.bits, parts]))
      .digest("hex");
  }
  private issued(id: string) {
    const row = this.db
      .prepare("SELECT code FROM tickets WHERE receipt=?")
      .get(id);
    return row ? { link: wallet + "#claim=" + String(row.code) } : null;
  }
  challenge(token: unknown, now: number): Challenge | { link: string } {
    const id = receipt(token);
    this.active(now);
    const issued = this.issued(id);
    if (issued) return issued;
    if (!this.status(now).remaining)
      throw new Problem(409, "All links have been given out.");
    const until = Math.min(this.meta.expires, now + lifetime);
    return { until, seed: this.sign(id, until), bits: this.bits };
  }
  redeem(token: unknown, until: unknown, nonces: unknown, now: number) {
    const id = receipt(token);
    this.active(now);
    const previous = this.issued(id);
    if (previous) return previous;
    if (
      typeof until !== "number" ||
      !Number.isSafeInteger(until) ||
      until > now + lifetime
    )
      throw invalid();
    if (until <= now)
      throw new Problem(410, "This challenge expired. Start again.");
    if (!Array.isArray(nonces) || nonces.length !== parts) throw invalid();
    const bytes = puzzle(this.sign(id, until));
    const view = new DataView(bytes.buffer);
    for (const [part, nonce] of nonces.entries()) {
      if (!Number.isInteger(nonce) || nonce < 0 || nonce > 0xffff_ffff)
        throw invalid();
      bytes[32] = part;
      view.setUint32(33, nonce);
      if (!passes(createHash("sha256").update(bytes).digest(), this.bits))
        throw invalid();
    }
    // SQLite serializes the entire read, allocation and retry decision, even
    // when two copies of the server use the same database.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.issued(id)) {
        this.db
          .prepare(
            "UPDATE tickets SET receipt=? WHERE rowid=(SELECT rowid FROM tickets WHERE receipt IS NULL ORDER BY rowid LIMIT 1)",
          )
          .run(id);
      }
      const result = this.issued(id);
      if (!result) throw new Problem(409, "All links have been given out.");
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

import { describe, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { Mnemonic, getBytes, sha256, toUtf8Bytes } from "ethers";
import {
  RECOVERY_SHEET_ATTACHMENT,
  RECOVERY_SHEET_MAX_BYTES,
  readRecoverySheet,
  recoverySheetPdf,
} from "../src/recoverySheet.js";
import { RootPhraseError } from "../src/root.js";

/** Public cross-language test vector. */
const VECTOR = "kid fan copper celery light swift carbon slim arrive steel coil ritual federal reveal topic decide fluid loud soldier tube garage rescue coin fire";
const phrase = Mnemonic.fromEntropy(getBytes(sha256(toUtf8Bytes("recovery sheet test")))).phrase;
const other = Mnemonic.fromEntropy(getBytes(sha256(toUtf8Bytes("another account")))).phrase;
const account = { id: "0x318cc619e28c82897bfd92fa562ac609beb9cad0", name: "Private account", createdAt: Date.UTC(2026, 10, 27) };
const latin1 = (bytes: Uint8Array) => Buffer.from(bytes).toString("latin1");
const fromLatin1 = (text: string) => new Uint8Array(Buffer.from(text, "latin1"));
const utf8 = (text: string) => new Uint8Array(Buffer.from(text, "utf8"));
/** The attachment's stream, as this writer lays it out. */
const attachment = /(<< \/Type \/EmbeddedFile [^\n]*?)\/Length (\d+) >>\nstream\n([\s\S]*?)\nendstream/;

describe("recovery sheet PDF", () => {
  const pdf = recoverySheetPdf(phrase, account);
  const text = latin1(pdf);

  it("is a one-page PDF with the words printed and attached; plain ASCII, nothing that loads", () => {
    expect(text.startsWith("%PDF-1.7\n")).toBe(true);
    expect(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(text)).toBe(true);
    expect(pdf.length).toBeLessThan(200_000);
    expect(text.match(/\/Type \/Page /g)).toHaveLength(1);
    for (const word of phrase.split(" ")) expect(text).toContain(`(${word}) Tj`);
    expect(text).toContain("(Anyone with this file or these words controls your funds.) Tj");
    // The attachment is the words, exactly, under a neutral name.
    expect(text).toContain(`/EmbeddedFiles << /Names [(${RECOVERY_SHEET_ATTACHMENT})`);
    expect(attachment.exec(text)?.[3]).toBe(`${phrase}\n`);
    expect(text).not.toContain("<pre>");
    expect(text).not.toMatch(/\/URI|\/JavaScript|\/JS\b|\/Launch|\/Image|\/FontFile|https?:/);
    // The file identifier is not a hash of the words.
    expect(text).not.toContain(sha256(toUtf8Bytes(phrase)).slice(2, 34));
    expect(Buffer.from(recoverySheetPdf(phrase, account)).equals(Buffer.from(pdf))).toBe(true);
  });

  it("keeps the optional setup code out of the attached recovery words", async () => {
    const sheet = recoverySheetPdf(phrase, { ...account, setupCode: "012345" });
    const rendered = latin1(sheet);
    expect(rendered).toContain("(Setup code) Tj");
    expect(rendered).toContain("(012345) Tj");
    expect(attachment.exec(rendered)?.[3]).toBe(`${phrase}\n`);
    expect(await readRecoverySheet(sheet)).toBe(phrase);
    expect(() => recoverySheetPdf(phrase, { ...account, setupCode: "12345a" })).toThrow();
  });

  it("prints each backup origin once without making it clickable or adding it to the words", async () => {
    const relayers = ["https://relay.example:8443", "http://127.0.0.1:9426", "https://relay.example:8443"];
    const sheet = recoverySheetPdf(phrase, { ...account, backupRelayers: relayers });
    const rendered = latin1(sheet);
    expect(rendered).toContain("(Backup relayers) Tj");
    expect(rendered.match(/HTTPS\s+relay \. example:8443/g)).toHaveLength(1);
    expect(rendered).toMatch(/HTTP\s+127 \. 0 \. 0 \. 1:9426/);
    expect(rendered).not.toMatch(/\/URI|\/JavaScript|\/Launch|https?:\/\//i);
    expect(attachment.exec(rendered)?.[3]).toBe(`${phrase}\n`);
    expect(await readRecoverySheet(sheet)).toBe(phrase);
  });

  it("drops noncanonical relayer hints and only considers the first ten entries", () => {
    const invalid = [
      "not an address", "ftp://relay.example", "https://relay.example/",
      "https://relay.example/path", "https://name@relay.example", "https://relay.example?query",
      "https://relay.example#id", "https://relay.example:443", "https://RELAY.example",
      `https://${"long.".repeat(59)}example`,
    ];
    const sheet = recoverySheetPdf(phrase, {
      ...account, backupRelayers: [...invalid, "https://eleventh.example"],
    });
    expect(sheet).toEqual(pdf);
  });

  it("reads back from the bytes, an ArrayBuffer or text, whatever the file is called", async () => {
    expect(await readRecoverySheet(pdf)).toBe(phrase);
    expect(await readRecoverySheet(pdf.slice().buffer)).toBe(phrase);
    expect(await readRecoverySheet(text)).toBe(phrase);
  });

  it("reads a copy another tool re-saved, with the attachment compressed", async () => {
    const resaved = text
      .replace(attachment, (_, dict: string) => {
        const packed = latin1(deflateSync(Buffer.from(`${phrase}\n`)));
        return `${dict}/Filter /FlateDecode /Length ${packed.length} >>\nstream\n${packed}\nendstream`;
      });
    expect(resaved).not.toContain(phrase);
    expect(await readRecoverySheet(fromLatin1(resaved))).toBe(phrase);
  });

  it("refuses a printed copy, which has the words only as page text, and says why", async () => {
    const printed = text.replace(attachment, (_, dict: string) => `${dict}/Length 0 >>\nstream\n\nendstream`);
    await expect(readRecoverySheet(fromLatin1(printed))).rejects.toThrow(/printed, scanned or saved again as a PDF/);
    await expect(readRecoverySheet(fromLatin1(printed))).rejects.toBeInstanceOf(RootPhraseError);
  });

  it("refuses a damaged PDF (one word changed) for its checksum, never guessing around it", async () => {
    const words = phrase.split(" ");
    const changed = [...words.slice(0, 23), words[23] === "zoo" ? "abandon" : "zoo"].join(" ");
    await expect(readRecoverySheet(fromLatin1(text.replaceAll(phrase, changed)))).rejects.toThrow(/valid recovery phrase/);
  });

  it("refuses a PDF carrying two different sets of words", async () => {
    const twice = text.replace("%%EOF", `9999 0 obj\n<< /Length ${other.length} >>\nstream\n${other}\nendstream\nendobj\n%%EOF`);
    await expect(readRecoverySheet(fromLatin1(twice))).rejects.toThrow(/more than one set of recovery words/);
  });

  it("matches the fixture the Rust CLI reads (seal-cli/src/root.rs)", () => {
    const fixture = new URL("./fixtures/recovery-sheet-v2.pdf", import.meta.url);
    const sheet = recoverySheetPdf(VECTOR, { ...account, createdAt: Date.UTC(2026, 10, 20, 12) });
    if (process.env.SEAL_WRITE_RECOVERY_SHEET) writeFileSync(fixture, sheet);
    expect(Buffer.from(sheet).equals(readFileSync(fixture))).toBe(true);
  });

  it("writes only valid phrases", () => {
    expect(() => recoverySheetPdf(phrase.replace(/^\w+/, "zoo"), account)).toThrow(RootPhraseError);
  });
});

describe("recovery input", () => {
  it("rejects HTML even when it contains a valid mnemonic", async () => {
    await expect(readRecoverySheet(`<pre>${phrase}</pre>`)).rejects.toThrow(/doesn’t hold/);
    expect(await readRecoverySheet(phrase)).toBe(phrase);
  });

  it("gives a clear error for the wrong file", async () => {
    await expect(readRecoverySheet(utf8("not a recovery file"))).rejects.toThrow(/24 words/);
    const accountFile = JSON.stringify({ format: "seal-account", version: 2, kdf: {}, wrappedKey: {}, iv: "", ciphertext: "x".repeat(5000) });
    await expect(readRecoverySheet(utf8(accountFile))).rejects.toThrow(/This is an account file/);
    await expect(readRecoverySheet(utf8('{"format":"seal-transfer"}'))).rejects.toThrow(/doesn’t hold 24 recovery words/);
    await expect(readRecoverySheet(utf8("<html><body><p>Holiday photos</p></body></html>"))).rejects.toThrow(/doesn’t hold 24 recovery words/);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array.from({ length: 6000 }, (_, i) => (i * 7) % 256)]);
    await expect(readRecoverySheet(png)).rejects.toThrow(/doesn’t hold 24 recovery words/);
    await expect(readRecoverySheet(new Uint8Array(RECOVERY_SHEET_MAX_BYTES + 1))).rejects.toThrow(/too large/);
    // A statement or any other PDF without words.
    const statementLike = "%PDF-1.7\n1 0 obj\n<< /Length 11 >>\nstream\n{\"a\": true}\nendstream\nendobj\n%%EOF\n";
    await expect(readRecoverySheet(utf8(statementLike))).rejects.toThrow(/This PDF doesn’t carry recovery words/);
  });
});

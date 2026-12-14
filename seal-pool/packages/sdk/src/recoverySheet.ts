/** A printable recovery PDF with the 24 words in an attached text file. */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import {
  ACCENT,
  BOX,
  CONTENT,
  DANGER,
  INK,
  Layout,
  MUTED,
  PAGE,
  RULE,
  ascii,
  isPdf,
  num,
  pdfDate,
  pdfStreamContents,
  rgb,
  winAnsi,
  wrap,
  writePdf,
  type Color,
  type Page,
} from "./pdf.js";
import { RootPhraseError, normalizeRootPhrase } from "./mnemonic.js";

/** The attached copy of the words. A neutral name: nothing in it says what the file is. */
export const RECOVERY_SHEET_ATTACHMENT = "words.txt";
/** A file larger than this is refused before it is read. */
export const RECOVERY_SHEET_MAX_BYTES = 16 * 1024 * 1024;

const WARNING = "Anyone with this file or these words controls your funds.";
const KEEP =
  "Keep it offline: print it, or keep it on a USB drive in a safe place. Never upload it, email it, photograph it, paste it into a website or chat, or type the words anywhere but SEAL. SEAL will never ask you for them except to restore your account.";
const WHAT =
  "These 24 words are your SEAL account. They restore it on any device, in any copy of the SEAL app, with no server and no password: your keys, and the funds the blockchain records for you. Payments others sent you are restored from your encrypted backup, which also opens only with these words.";
const STEPS = [
  "Open SEAL and choose Restore.",
  "Drop this file in, or type the 24 words in order.",
  "Choose a device password for that browser.",
];
const LOSS =
  "Losing this file and every device that holds your account means losing the account. Nobody, including the SEAL team, can recover it for you.";
const ATTACHED = `SEAL reads the words from this PDF itself: they are attached to it as ${RECOVERY_SHEET_ATTACHMENT}. A copy printed, scanned or saved again as a PDF loses that attachment; type the words from this page instead.`;
const WARN_FILL: Color = [1, 0.95, 0.95];

interface SheetAccount {
  id: string;
  name: string;
  /** Optional, non-secret confirmation that the user opened the downloaded sheet. */
  setupCode?: string;
  /** Candidate origins for manual recovery. Never used as network configuration. */
  backupRelayers?: readonly string[];
}

/** Print only canonical web origins. Separate the parts so readers do not turn
 * an address next to the words into a clickable URL. Keep the port, if any. */
function relayerHints(origins: readonly string[] = []): string[] {
  const hints = new Set<string>();
  for (const origin of origins.slice(0, 10)) {
    if (typeof origin !== "string" || origin.length > 300) continue;
    try {
      const url = new URL(origin);
      if (url.origin !== origin || !["https:", "http:"].includes(url.protocol)) continue;
      const scheme = url.protocol.slice(0, -1).toUpperCase();
      hints.add(`${scheme}   ${url.host.replaceAll(".", " . ")}`);
    } catch {
      // A malformed hint must never prevent the owner from saving the words.
    }
  }
  return [...hints];
}

function render(words: string[], account: SheetAccount, made: string): Page[] {
  const layout = new Layout();
  const left = PAGE.left;
  layout.y -= 22;
  layout.text(left, layout.y, winAnsi("Recovery sheet"), "F2", 22);
  if (account.setupCode !== undefined) {
    if (!/^[0-9]{6}$/.test(account.setupCode)) throw new Error("Invalid setup code.");
    const x = left + CONTENT - 158;
    layout.rect(x, layout.y - 6, 158, 28, BOX);
    layout.text(x + 10, layout.y + 3, "Setup code", "F2", 11, ACCENT);
    layout.text(x + 82, layout.y + 1, account.setupCode, "F3", 16, INK);
  }
  layout.y -= 17;
  layout.text(left, layout.y, winAnsi(`Account ${account.name} · ${account.id.slice(0, 10)}… · made ${made}`), "F1", 9, MUTED);

  // The warning, in a red box.
  const keep = wrap(KEEP, "F1", 9.2, CONTENT - 24);
  const box = 20 + 8 + keep.length * 12.4 + 10;
  layout.y -= 16;
  const top = layout.y;
  layout.rect(left, top - box, CONTENT, box, WARN_FILL);
  layout.current.ops.push(`${rgb(DANGER)} RG 1.4 w ${num(left)} ${num(top - box)} ${num(CONTENT)} ${num(box)} re S`);
  let y = top - 20;
  layout.text(left + 12, y, winAnsi(WARNING), "F2", 10.5, DANGER);
  y -= 8;
  for (const line of keep) layout.text(left + 12, (y -= 12.4), line, "F1", 9.2);
  layout.y = top - box;

  // The 24 words, numbered, three to a row.
  const gap = 8;
  const cell = (CONTENT - 2 * gap) / 3;
  const height = 26;
  layout.y -= 18;
  words.forEach((word, i) => {
    const x = left + (i % 3) * (cell + gap);
    const bottom = layout.y - Math.floor(i / 3) * (height + 6) - height;
    layout.current.ops.push(`${rgb(RULE)} RG 0.8 w ${num(x)} ${num(bottom)} ${num(cell)} ${num(height)} re S`);
    layout.text(x + 9, bottom + 9, winAnsi(String(i + 1)), "F1", 9, MUTED);
    layout.text(x + 30, bottom + 8.4, winAnsi(word), "F3", 13.5, INK);
  });
  layout.y -= (words.length / 3) * (height + 6);

  layout.heading("What this is", 60);
  layout.paragraph(WHAT, { size: 9.4 });
  layout.heading("How to restore", 50);
  STEPS.forEach((step, i) => {
    layout.y -= 13;
    layout.text(left + 2, layout.y, winAnsi(`${i + 1}.`), "F2", 9.4);
    layout.text(left + 18, layout.y, winAnsi(step), "F1", 9.4);
  });
  layout.space(8);
  layout.paragraph(LOSS, { size: 9.4 });
  layout.space(14);
  layout.line(left, layout.y, left + CONTENT, layout.y);
  layout.space(2);
  layout.paragraph(ATTACHED, { size: 7.8, color: MUTED });

  const relayers = relayerHints(account.backupRelayers);
  if (relayers.length) {
    layout.heading("Backup relayers", 55);
    layout.paragraph(
      "These relayers were configured when you saved this file. Some may have no copy. If you added one yourself, check its address and add it in Settings before restoring. Remove spaces around dots. Never give a relayer these words or this file.",
      { size: 9 },
    );
    layout.space(5);
    for (const hint of relayers) layout.paragraph(hint, { font: "F3", size: 8.5 });
  }
  return layout.pages;
}

/**
 * The recovery sheet of `phrase` as a PDF. `createdAt` (milliseconds) is the date printed on it.
 * The same input gives the same bytes.
 */
export function recoverySheetPdf(
  phrase: string,
  account: SheetAccount & { createdAt?: number },
): Uint8Array {
  const words = normalizeRootPhrase(phrase).split(" ");
  const createdAt = account.createdAt ?? Date.now();
  const seconds = Math.floor(createdAt / 1000);
  const line = words.join(" ");
  return writePdf(render(words, account, new Date(createdAt).toISOString().slice(0, 10)), {
    comments: [], // The recovery PDF is plain ASCII, including its header.
    info: `/Title (Recovery sheet) /Creator (SEAL) /Producer (SEAL) /CreationDate (${pdfDate(seconds)})`,
    attachment: {
      name: RECOVERY_SHEET_ATTACHMENT,
      type: "text/plain",
      data: ascii(`${line}\n`),
      description: "The 24 words, as SEAL reads them back",
      modified: seconds,
    },
    // Not derived from the words: a file identifier must not be a fingerprint of the secret.
    id: bytesToHex(sha256(utf8ToBytes(`seal.recovery-sheet|${account.id}|${createdAt}`))).slice(0, 32),
  });
}

// ---------------------------------------------------------------------------------------------
// Reading.

const NOT_A_SHEET =
  "This file doesn’t hold 24 recovery words. Choose the recovery file SEAL saved (PDF), or type the words.";
const PDF_WITHOUT_WORDS =
  "This PDF doesn’t carry recovery words SEAL can read: a copy printed, scanned or saved again as a PDF loses them. Choose the file SEAL saved (PDF), or type the 24 words printed on it.";
const ACCOUNT_FILE =
  "This is an account file. It opens only with your recovery words: choose your recovery file (PDF), or type the words.";
const SEVERAL =
  "This file holds more than one set of recovery words. Choose the recovery file SEAL saved for this account.";

async function readPdf(bytes: Uint8Array): Promise<string> {
  const found = new Set<string>();
  /** Nothing but 24 words, failing their checksum: a damaged sheet, refused as such. */
  let damaged: unknown;
  const attempt = (text: string) => {
    try {
      return normalizeRootPhrase(text);
    } catch (error) {
      if (/^\s*[a-z]+(?:\s+[a-z]+){23}\s*$/i.test(text)) damaged ??= error;
    }
  };
  for await (const content of pdfStreamContents(bytes, 4096)) {
    // Anything else (a page's drawing, a font) is not the words.
    const phrase = attempt(new TextDecoder("latin1").decode(content));
    if (phrase) found.add(phrase);
  }
  if (found.size > 1) throw new RootPhraseError(SEVERAL);
  const [phrase] = found;
  if (phrase) return phrase;
  if (damaged) throw damaged;
  throw new RootPhraseError(PDF_WITHOUT_WORDS);
}

/** Read the wallet's PDF, or the literal mnemonic supplied by the account owner. */
export async function readRecoverySheet(input: Uint8Array | ArrayBuffer | string): Promise<string> {
  if ((typeof input === "string" ? input.length : input.byteLength) > RECOVERY_SHEET_MAX_BYTES)
    throw new RootPhraseError("This file is too large to be a recovery file.");
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input);
  if (isPdf(bytes)) return readPdf(bytes);
  const text = new TextDecoder().decode(bytes);
  if (/^\s*\{/.test(text) && /"format"\s*:\s*"seal-account/.test(text)) throw new RootPhraseError(ACCOUNT_FILE);
  if (text.length > 4096 || /[<>{}\u0000-\u0008]/.test(text)) throw new RootPhraseError(NOT_A_SHEET);
  return normalizeRootPhrase(text);
}

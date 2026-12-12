/**
 * Account statements as PDF (docs/guides/STATEMENTS.md): a printable rendering of a statement and
 * the activity derived from it, which carries the statement itself, byte for byte, as an attached
 * file named `seal-statement.json`. The pages are for people; the attachment is what a verifier
 * checks, deriving the activity again from the chain. The same statement and activity give the
 * same bytes: nothing here reads a clock or a random source.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  ACCENT,
  BOX,
  CONTENT,
  DANGER,
  FILL,
  INK,
  Layout,
  MUTED,
  PAGE,
  RULE,
  inflate,
  isPdf,
  num,
  pdfDate,
  pdfStreams,
  pdfString,
  rgb,
  width,
  winAnsi,
  wrap,
  writePdf,
  type Color,
  type Font,
  type Page,
} from "../pdf.js";
import { positionOf, type PoolPosition } from "./position.js";
import { STATEMENT_STAMP } from "./statementStamp.js";
import {
  STATEMENT_LIMITS,
  StatementFormatError,
  parseStatement,
  rowsInScope,
  statementDigest,
  statementJson,
  statementPosition,
  type Statement,
  type StatementActivity,
  type StatementAmount,
  type StatementRow,
} from "./statement.js";

/** The attachment's name inside the PDF. */
export const STATEMENT_PDF_ATTACHMENT = "seal-statement.json";
/** Where a recipient checks a statement, printed on every PDF. */
export const STATEMENT_VERIFY_URL = "https://app.sealpool.app/verify";
/** A PDF larger than this is refused before it is read. */
export const STATEMENT_PDF_MAX_BYTES = 64 * 1024 * 1024;
/** Block explorers the PDF links transactions to, by chain. */
export const STATEMENT_EXPLORERS: Readonly<Record<string, string>> = Object.freeze({
  "1": "https://etherscan.io",
  "11155111": "https://sepolia.etherscan.io",
  "8453": "https://basescan.org",
  "84532": "https://sepolia.basescan.org",
});
/** What the PDF and the app print for each funding address. */
export const SCREENING_TEXT = Object.freeze({
  clear: "Not on the screening list",
  listed: "On the screening list",
  none: "No screening in this statement",
});

/** A transaction's page on its chain's explorer, or undefined for a chain without one. */
export function statementTransactionUrl(chainId: string | number | bigint, hash: string, explorer?: string) {
  const base = explorer ?? STATEMENT_EXPLORERS[String(chainId)];
  return base && /^0x[0-9a-f]{64}$/i.test(hash) ? `${base.replace(/\/+$/, "")}/tx/${hash}` : undefined;
}

// ---------------------------------------------------------------------------------------------
// What a statement says, in rows a person reads: shared by the PDF and the app.

export interface StatementReportAmount {
  amount: string;
  asset: string;
  /** Pool shares of an earning (Aave) position, not token units: marked `*`. */
  shares: boolean;
}
export interface StatementReportParty {
  text: string;
  /** An address: printed in full, in a fixed-width font. */
  address?: boolean;
}
export interface StatementReportRow {
  /** `YYYY-MM-DD` and `HH:MM`, UTC. */
  date: string;
  time: string;
  type: string;
  out: StatementReportAmount[];
  in: StatementReportAmount[];
  party: StatementReportParty[];
  note?: string;
  transaction: string;
  url?: string;
  /** 1-based index of the transaction in `transactions`. */
  ref: number;
}
export interface StatementReportBalance extends StatementReportAmount {
  position: string;
}
export interface StatementReportScreening {
  text: string;
  addresses: { address: string; listed?: boolean; result: string }[];
}
export interface StatementReport {
  account: string;
  address?: string;
  network: string;
  chainId: string;
  pool: string;
  block: number;
  blockHash: string;
  time: string;
  issued: string;
  covers: string;
  audience?: string;
  reference?: string;
  balances: StatementReportBalance[];
  rows: StatementReportRow[];
  transactions: string[];
  transactionUrls: (string | undefined)[];
  screening: StatementReportScreening;
  shares: boolean;
  disclosure: string[];
  digest: string;
  proofs: number;
}

const utc = (seconds: number) => new Date(seconds * 1000).toISOString();
const utcTime = (seconds: number) => `${utc(seconds).slice(0, 19).replace("T", " ")} UTC`;
/** `0x12345678…abcd`. */
export const shortStatementHash = (value: string) =>
  value.length > 14 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value;

function units(value: string | bigint, decimals: number) {
  const raw = BigInt(value);
  const scale = 10n ** BigInt(decimals);
  const whole = (raw / scale).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = decimals
    ? (raw % scale).toString().padStart(decimals, "0").slice(0, 8).replace(/0+$/, "")
    : "";
  return fraction ? `${whole}.${fraction}` : whole;
}

/** An amount in its asset's units. Shares of an Aave position carry six more decimals. */
export function statementAmount(
  amount: StatementAmount,
  positions: readonly PoolPosition[],
): StatementReportAmount {
  const p = statementPosition(positions, amount.position);
  const aave = positionOf(amount.position).mode === "aave";
  const shares = amount.unit === "shares" && aave;
  if (!p) return { amount: units(amount.value, 0), asset: `units of ${shortStatementHash(amount.position)}`, shares };
  return {
    amount: units(amount.value, p.decimals + (shares ? 6 : 0)),
    asset: aave && amount.unit === "shares" ? `${p.symbol} (earning)` : p.symbol,
    shares,
  };
}

/** The row types, as the PDF and the app name them. */
export const STATEMENT_ROW_TYPES: Readonly<Record<StatementRow["kind"], string>> = Object.freeze({
  deposit: "Deposit",
  withdrawal: "Withdrawal",
  swap: "Swap",
  trade: "Private trade",
  conversion: "Moved between earn and idle",
  sent: "Payment sent",
  received: "Payment received",
  refund: "Took back a payment",
  internal: "Internal action",
});
const SEAL_USER = { text: "Another SEAL user" };

function partyOf(row: StatementRow): { party: StatementReportParty[]; note?: string } {
  switch (row.kind) {
    case "deposit": {
      const party: StatementReportParty[] = [];
      for (const f of row.funding ?? []) {
        party.push({ text: f.address, address: true });
        if (f.via === "sponsored") party.push({ text: "signed the deposit" });
        if (f.via === "deposit-address" && f.depositAddress !== f.address)
          party.push({ text: `through deposit address ${f.depositAddress}` });
        if (f.via === "deposit-address" && f.depositAddress === f.address)
          party.push({ text: "deposit address (no token transfers found)" });
      }
      return { party };
    }
    case "withdrawal":
      return { party: row.recipient ? [{ text: row.recipient, address: true }] : [] };
    case "swap":
      return { party: [{ text: "SEAL intents contract" }] };
    case "conversion":
    case "internal":
      return { party: [{ text: "Within this account" }] };
    case "sent": {
      const open = row.reclaimable?.filter((r) => r.status === "open").length ?? 0;
      const claimed = row.reclaimable?.filter((r) => r.status === "claimed").length ?? 0;
      const refunded = row.reclaimable?.filter((r) => r.status === "refunded").length ?? 0;
      const status = [
        claimed ? `${claimed} claimed` : "",
        refunded ? `${refunded} taken back` : "",
        open ? `${open} not yet claimed` : "",
      ].filter(Boolean);
      return {
        party: [SEAL_USER],
        note: status.length
          ? `Reclaimable: ${status.join(", ")}.`
          : "Includes any private relayer fee.",
      };
    }
    default:
      return { party: [SEAL_USER] };
  }
}

/** What the screening says, in words. */
function screeningOf(statement: Statement, activity: StatementActivity): StatementReportScreening {
  const check = statement.screening;
  const stated = new Map(check?.addresses.map((a) => [a.address, a.listed]));
  const addresses = activity.fundingAddresses.map((address) => {
    const listed = stated.get(address);
    return {
      address,
      listed,
      result: listed === undefined ? SCREENING_TEXT.none : listed ? SCREENING_TEXT.listed : SCREENING_TEXT.clear,
    };
  });
  if (!activity.fundingAddresses.length)
    return { text: "No deposits in this statement, so no funding addresses to screen.", addresses };
  if (!check) return { text: `${SCREENING_TEXT.none}.`, addresses };
  return {
    text: `Each address a deposit came from, checked against the SEAL app's deposit screening list (eth-labels, revision ${check.revision.slice(0, 12)}: sanctioned, exploit and phishing addresses) on ${utcTime(Math.floor(check.checkedAt / 1000))}.`,
    addresses,
  };
}

function scopeText(statement: Statement) {
  const { scope } = statement;
  if (scope.kind === "all") return "Whole history";
  return `${utc(scope.from).slice(0, 10)} to ${utc(scope.to).slice(0, 10)} (UTC)`;
}

/** What the file reveals to whoever holds it. */
export function statementDisclosure(statement: Statement): string[] {
  return [
    `The ${statement.notes.length} private notes it lists are opened: their exact amounts, that they are this account's, and the transactions that made and spent them. The holder can't spend them.`,
    "Their nullifiers: the holder can see when a listed note that is still unspent is spent later (not where it goes).",
    "The account's key (pk), the same on every statement it makes, so statements given to different people can be matched.",
    "Each address a deposit came from, and whether it was on the screening list.",
    "Nothing about other SEAL users beyond the fact that they paid this account or were paid by it.",
  ];
}

/** The statement and its activity as a person reads them. */
export function statementReport(
  statement: Statement,
  activity: StatementActivity,
  options: { positions: readonly PoolPosition[]; network?: string; explorer?: string },
): StatementReport {
  const chainId = statement.deployment.chainId;
  const transactions: string[] = [];
  const refs = new Map<string, number>();
  const rows = rowsInScope(activity, statement.scope).map((row): StatementReportRow => {
    let ref = refs.get(row.transaction);
    if (ref === undefined) {
      transactions.push(row.transaction);
      refs.set(row.transaction, (ref = transactions.length));
    }
    const amount = (a: StatementAmount) => statementAmount(a, options.positions);
    const { party, note } = partyOf(row);
    const out = row.out.map(amount);
    if (row.kind === "sent") for (const r of row.reclaimable ?? []) out.push(amount(r.amount));
    return {
      date: utc(row.time).slice(0, 10),
      time: utc(row.time).slice(11, 16),
      type: STATEMENT_ROW_TYPES[row.kind],
      out,
      in: row.in.map(amount),
      party,
      ...(row.fee ? { note: `Relayer fee ${amount(row.fee).amount} ${amount(row.fee).asset}, taken from the payout.` } : note ? { note } : {}),
      transaction: row.transaction,
      url: statementTransactionUrl(chainId, row.transaction, options.explorer),
      ref,
    };
  });
  const balances = activity.balances.map((b) => ({
    ...statementAmount({ position: b.position, value: b.shares, unit: "shares" }, options.positions),
    position: b.position,
  }));
  return {
    account: statement.account.pk,
    address: statement.account.address,
    network: options.network ? `${options.network} (chain ${chainId})` : `Chain ${chainId}`,
    chainId,
    pool: statement.deployment.pool,
    block: statement.asOf.block,
    blockHash: statement.asOf.hash,
    time: utcTime(statement.asOf.time),
    issued: utcTime(statement.issuedAt),
    covers: scopeText(statement),
    audience: statement.audience,
    reference: statement.reference,
    balances,
    rows,
    transactions,
    transactionUrls: transactions.map((hash) => statementTransactionUrl(chainId, hash, options.explorer)),
    screening: screeningOf(statement, activity),
    shares: [...rows.flatMap((r) => [...r.out, ...r.in]), ...balances].some((a) => a.shares),
    disclosure: statementDisclosure(statement),
    digest: statementDigest(statement),
    proofs: statement.proofs.length,
  };
}

export const STATEMENT_SHARES_NOTE =
  "* Amounts marked * are pool shares of an earning (Aave) position, shown in the asset's units; what they redeem for grows with the position's yield.";
export const STATEMENT_PDF_NOTE =
  "Open that page and drop this PDF on it: no account is needed. The check reads the statement attached to this PDF (the file seal-statement.json), verifies its key proofs, and derives every row and balance again from the blockchain. These pages are a rendering of that check; if they ever differ from it, the check is what counts.";

interface Cell {
  lines: { text: string; font: Font; color?: Color; uri?: string }[];
}
interface Column {
  title: string;
  width: number;
  align?: "right";
}
const BODY = 7.6;
const MONO = 7;
const LEADING = 9.6;
const PAD = 3;

function cellLines(
  parts: { text: string; mono?: boolean; muted?: boolean; bold?: boolean; color?: Color; uri?: string }[],
  column: Column,
): Cell {
  const lines: Cell["lines"] = [];
  for (const part of parts) {
    const font: Font = part.mono ? "F3" : part.bold ? "F2" : "F1";
    const size = part.mono ? MONO : BODY;
    for (const text of wrap(part.text, font, size, column.width - 2 * PAD))
      lines.push({ text, font, color: part.uri ? ACCENT : (part.color ?? (part.muted ? MUTED : INK)), uri: part.uri });
  }
  return { lines };
}

const rowHeight = (row: Cell[]) => Math.max(1, ...row.map((c) => c.lines.length)) * LEADING + 2 * PAD;

function table(layout: Layout, columns: Column[], rows: Cell[][]) {
  const header = (next: Cell[] | undefined) => {
    const height = LEADING + 2 * PAD;
    layout.need(height + (next ? rowHeight(next) : 0));
    layout.rect(PAGE.left, layout.y - height, CONTENT, height, FILL);
    let x = PAGE.left;
    for (const column of columns) {
      const title = winAnsi(column.title);
      const tx = column.align === "right" ? x + column.width - PAD - width(title, "F2", 7.2) : x + PAD;
      layout.text(tx, layout.y - PAD - 7, title, "F2", 7.2, MUTED);
      x += column.width;
    }
    layout.y -= height;
  };
  header(rows[0]);
  for (const row of rows) {
    const height = rowHeight(row);
    if (layout.y - height < PAGE.bottom) {
      layout.page();
      header(row);
    }
    let x = PAGE.left;
    row.forEach((cell, i) => {
      const column = columns[i];
      cell.lines.forEach((line, j) => {
        const size = line.font === "F3" ? MONO : BODY;
        const baseline = layout.y - PAD - 7 - j * LEADING;
        const w = width(line.text, line.font, size);
        const tx = column.align === "right" ? x + column.width - PAD - w : x + PAD;
        layout.text(tx, baseline, line.text, line.font, size, line.color ?? INK);
        if (line.uri) layout.current.links.push({ rect: [tx, baseline - 2, tx + w, baseline + size], uri: line.uri });
      });
      x += column.width;
    });
    layout.y -= height;
    layout.line(PAGE.left, layout.y, PAGE.left + CONTENT, layout.y);
  }
}

function keyValues(layout: Layout, rows: [string, string, boolean?][]) {
  const labelWidth = 112;
  for (const [label, value, mono] of rows) {
    const lines = wrap(value, mono ? "F3" : "F1", mono ? 8.2 : 9, CONTENT - labelWidth);
    const height = lines.length * 12.4 + 2;
    layout.need(height);
    layout.y -= 12.4;
    layout.text(PAGE.left, layout.y, winAnsi(label), "F1", 8.4, MUTED);
    lines.forEach((line, i) =>
      layout.text(PAGE.left + labelWidth, layout.y - i * 12.4, line, mono ? "F3" : "F1", mono ? 8.2 : 9),
    );
    layout.y -= (lines.length - 1) * 12.4 + 2;
  }
}

const sideText = (a: StatementReportAmount) => `${a.amount}${a.shares ? "*" : ""} ${a.asset}`.trim();

/** The stamp's side, in points. */
const STAMP = 108;

function render(report: StatementReport): Page[] {
  const layout = new Layout();
  layout.y -= 19;
  layout.text(PAGE.left, layout.y, winAnsi("SEAL account statement"), "F2", 19);
  layout.y -= 15;
  layout.text(
    PAGE.left,
    layout.y,
    winAnsi("Proof of funds: this account's own history on the blockchain, proved with the account's key."),
    "F1",
    9.5,
    MUTED,
  );
  layout.y -= 10;
  // The stamp, 1.5 in wide, in the first page's top right corner, reaching into the margin.
  layout.image(STATEMENT_STAMP, PAGE.width - PAGE.right - STAMP + 30, PAGE.height - PAGE.top - STAMP + 30, STAMP, STAMP, 0.9);
  layout.y -= 4;
  keyValues(layout, [
    ["Account key", report.account, true],
    ["Network", report.network],
    ["Pool", report.pool, true],
    ["Statement block", `${report.block}`],
    ["Block hash", report.blockHash, true],
    ["Statement time", report.time],
    ["Covers", report.covers],
    ...(report.audience ? [["Made for", report.audience] as [string, string]] : []),
    ...(report.reference ? [["Reference", report.reference] as [string, string]] : []),
    ["Issued", `${report.issued}, by the maker's clock`],
  ]);

  layout.heading(`Balances as of block ${report.block}`);
  if (!report.balances.length) layout.paragraph("Nothing held.", { color: MUTED });
  else {
    const columns: Column[] = [
      { title: "Asset", width: 110 },
      { title: "Amount", width: 140, align: "right" },
      { title: "", width: 14 },
      { title: "Pool position", width: CONTENT - 264 },
    ];
    table(
      layout,
      columns,
      report.balances.map((b) => [
        cellLines([{ text: b.asset, bold: true }], columns[0]),
        cellLines([{ text: `${b.amount}${b.shares ? "*" : ""}` }], columns[1]),
        cellLines([], columns[2]),
        cellLines([{ text: b.position, mono: true }], columns[3]),
      ]),
    );
  }

  layout.heading(`Activity (${report.rows.length} ${report.rows.length === 1 ? "entry" : "entries"})`);
  if (!report.rows.length) layout.paragraph("No activity in this statement.", { color: MUTED });
  else {
    const columns: Column[] = [
      { title: "Date (UTC)", width: 46 },
      { title: "Type", width: 69 },
      { title: "Out", width: 76, align: "right" },
      { title: "In", width: 76, align: "right" },
      { title: "Counterparty or funding address", width: 183 },
      { title: "Transaction", width: CONTENT - 450 },
    ];
    const side = (amounts: StatementReportAmount[], other: StatementReportAmount[], column: Column) =>
      cellLines(
        amounts.length ? amounts.map((a) => ({ text: sideText(a) })) : other.length ? [] : [{ text: "–", muted: true }],
        column,
      );
    table(
      layout,
      columns,
      report.rows.map((row) => [
        cellLines([{ text: row.date }, { text: row.time, muted: true }], columns[0]),
        cellLines([{ text: row.type }], columns[1]),
        side(row.out, row.in, columns[2]),
        side(row.in, row.out, columns[3]),
        cellLines(
          [
            ...row.party.map((p) => ({ text: p.text, mono: p.address, muted: !p.address && p !== row.party[0] })),
            ...(row.note ? [{ text: row.note, muted: true }] : []),
          ],
          columns[4],
        ),
        cellLines(
          [{ text: shortStatementHash(row.transaction), mono: true, uri: row.url }, { text: `[${row.ref}]`, muted: true }],
          columns[5],
        ),
      ]),
    );
  }
  if (report.shares) {
    layout.space(4);
    layout.paragraph(STATEMENT_SHARES_NOTE, { size: 7.4, color: MUTED });
  }
  layout.heading("Screening of funding addresses");
  layout.paragraph(report.screening.text);
  if (report.screening.addresses.length) {
    layout.space(6);
    const columns: Column[] = [
      { title: "Address", width: 200 },
      { title: "Result", width: CONTENT - 200 },
    ];
    table(
      layout,
      columns,
      report.screening.addresses.map((a) => [
        cellLines([{ text: a.address, mono: true }], columns[0]),
        cellLines([{ text: a.result, bold: a.listed, color: a.listed ? DANGER : INK }], columns[1]),
      ]),
    );
  }

  layout.heading("What this file reveals to whoever holds it");
  for (const line of report.disclosure) layout.paragraph(line, { bullet: true });
  layout.paragraph("A statement shows the notes its maker chose to list; it can't prove that no others exist.", {
    bullet: true,
  });

  layout.heading("Check this statement", 130);
  const note = wrap(STATEMENT_PDF_NOTE, "F1", 8.6, CONTENT - 20);
  const facts: [string, string][] = [
    ["Account key", report.account],
    ["Contents (keccak256)", report.digest],
    ["Key proofs", `${report.proofs} transact ${report.proofs === 1 ? "proof" : "proofs"} bound to these contents`],
  ];
  const factLines = facts.map(([label, value]) => [label, wrap(value, "F3", 7.4, CONTENT - 130)] as const);
  const height = 22 + 6 + note.length * 11.8 + 8 + factLines.reduce((n, [, l]) => n + l.length * 10, 0) + 12;
  layout.space(6);
  layout.need(height);
  const top = layout.y;
  layout.rect(PAGE.left, top - height, CONTENT, height, BOX);
  layout.rect(PAGE.left, top - height, 2.4, height, ACCENT);
  let y = top - 22;
  const verify = winAnsi(`Verify at ${STATEMENT_VERIFY_URL}`);
  layout.text(PAGE.left + 12, y, verify, "F2", 11.5, ACCENT);
  layout.current.links.push({
    rect: [PAGE.left + 12, y - 3, PAGE.left + 12 + width(verify, "F2", 11.5), y + 11],
    uri: STATEMENT_VERIFY_URL,
  });
  y -= 6;
  for (const line of note) layout.text(PAGE.left + 12, (y -= 11.8), line, "F1", 8.6);
  y -= 8;
  for (const [label, lines] of factLines)
    lines.forEach((line, i) => {
      y -= 10;
      if (i === 0) layout.text(PAGE.left + 12, y, winAnsi(label), "F1", 7.6, MUTED);
      layout.text(PAGE.left + 118, y, line, "F3", 7.4);
    });
  layout.y = top - height;

  if (report.transactions.length) {
    layout.heading("Transaction hashes");
    for (const [i, hash] of report.transactions.entries()) {
      layout.need(10.4);
      layout.y -= 10.4;
      layout.text(PAGE.left, layout.y, winAnsi(`[${i + 1}]`), "F1", 7.6, MUTED);
      const uri = report.transactionUrls[i];
      layout.text(PAGE.left + 30, layout.y, winAnsi(hash), "F3", 7.6, uri ? ACCENT : INK);
      if (uri)
        layout.current.links.push({
          rect: [PAGE.left + 30, layout.y - 2, PAGE.left + 30 + width(winAnsi(hash), "F3", 7.6), layout.y + 7.6],
          uri,
        });
    }
  }

  const pages = layout.pages;
  const left = winAnsi(
    `SEAL account statement · account ${shortStatementHash(report.account)} · block ${report.block} · verify at ${STATEMENT_VERIFY_URL}`,
  );
  pages.forEach((page, i) => {
    const right = winAnsi(`Page ${i + 1} of ${pages.length}`);
    page.ops.push(`${rgb(RULE)} RG 0.6 w ${num(PAGE.left)} 42 m ${num(PAGE.left + CONTENT)} 42 l S`);
    page.ops.push(`BT /F1 7 Tf ${rgb(MUTED)} rg ${num(PAGE.left)} 30 Td ${pdfString(left)} Tj ET`);
    page.ops.push(
      `BT /F1 7 Tf ${rgb(MUTED)} rg ${num(PAGE.left + CONTENT - width(right, "F1", 7))} 30 Td ${pdfString(right)} Tj ET`,
    );
  });
  return pages;
}

/** A printable PDF of `statement` and its activity that carries the statement itself. */
export function statementPdf(
  statement: Statement,
  activity: StatementActivity,
  options: { positions: readonly PoolPosition[]; network?: string; explorer?: string },
): Uint8Array {
  const json = new TextEncoder().encode(statementJson(statement));
  const name = pdfString(STATEMENT_PDF_ATTACHMENT);
  return writePdf(render(statementReport(statement, activity, options)), {
    info: `/Title (SEAL account statement) /Subject ${pdfString(winAnsi(`Statement of SEAL account ${shortStatementHash(statement.account.pk)} as of block ${statement.asOf.block}`))} /Keywords (seal.statement) /Creator (SEAL) /Producer (SEAL statement writer) /CreationDate (${pdfDate(statement.issuedAt)}) /SEALStatement ${name}`,
    attachment: {
      name: STATEMENT_PDF_ATTACHMENT,
      type: "application/json",
      data: json,
      description: "SEAL account statement: the data these pages render",
      modified: statement.issuedAt,
    },
    id: bytesToHex(sha256(json)).slice(0, 32),
  });
}

/**
 * The statement inside a SEAL statement PDF (or a bare statement JSON file). Every attached JSON
 * that is a statement is read; the visible pages are ignored. Refuses a PDF with none, or two.
 */
export async function readStatementFile(input: Uint8Array | ArrayBuffer): Promise<Statement> {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length > STATEMENT_PDF_MAX_BYTES) throw new StatementFormatError("This file is too large to be a statement.");
  if (!isPdf(bytes)) {
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes).trim();
    if (text.startsWith("{")) return parseStatement(text);
    throw new StatementFormatError("This file isn’t a PDF.");
  }
  const text = new TextDecoder("latin1").decode(bytes);
  const found = new Map<string, Statement>();
  let failure: unknown;
  let budget = 4 * STATEMENT_LIMITS.bytes;
  for (const { dict, data } of pdfStreams(bytes, text)) {
    const filter = /\/Filter\s*(\[[^\]]*\]|\/[A-Za-z0-9]+)/.exec(dict)?.[1].replace(/[[\]\s]/g, "");
    let content: Uint8Array | undefined;
    if (!filter) content = data;
    else if (filter === "/FlateDecode" && !/\/DecodeParms/.test(dict) && budget > 0) {
      content = await inflate(data, Math.min(STATEMENT_LIMITS.bytes, budget));
      budget -= content?.length ?? data.length;
    }
    if (!content || content.length > STATEMENT_LIMITS.bytes) continue;
    const json = new TextDecoder("utf-8", { fatal: false }).decode(content).trim();
    if (!json.startsWith("{") || !json.includes("seal.statement")) continue;
    try {
      const statement = parseStatement(json);
      found.set(JSON.stringify(statement), statement);
    } catch (error) {
      failure = error;
    }
  }
  if (found.size > 1)
    throw new StatementFormatError("This PDF holds more than one statement. Ask for the original file SEAL made.");
  const [statement] = found.values();
  if (statement) return statement;
  if (failure instanceof StatementFormatError)
    throw new StatementFormatError(`The statement inside this PDF can’t be read: ${failure.message}`);
  throw new StatementFormatError(
    "This PDF has no SEAL statement inside it. Printing, scanning or “saving as PDF” drops it: ask for the original file SEAL made.",
  );
}

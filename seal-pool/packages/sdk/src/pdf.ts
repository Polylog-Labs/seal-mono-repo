/**
 * A minimal PDF 1.7 producer and reader, shared by the account statement (`statementPdf.ts`) and
 * the recovery sheet (`recoverySheet.ts`): the standard Helvetica and Courier fonts (never
 * embedded), WinAnsi text, lines and filled rectangles, uncompressed streams, and one attached file
 * that any PDF tool can save. The reader walks a file's streams, compressed or not, so a copy
 * another tool re-saved still gives its attachment back.
 */

// ---------------------------------------------------------------------------------------------
// Text in the standard fonts: WinAnsi bytes and Adobe's widths (per 1000 em, codes 32–255).

const HELVETICA =
  "278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556," +
  "1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556," +
  "333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584,0," +
  "556,0,222,556,333,1000,556,556,333,1000,667,333,1000,0,611,0,0,222,222,333,333,350,556,1000,333,1000,500,333,944,0,500,667," +
  "278,333,556,556,556,556,260,556,333,737,370,556,584,333,737,333,400,584,333,333,333,556,537,278,333,333,365,556,834,834,834,611," +
  "667,667,667,667,667,667,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611," +
  "556,556,556,556,556,556,889,500,556,556,556,556,278,278,278,278,556,556,556,556,556,556,556,584,611,556,556,556,556,500,556,500";
const HELVETICA_BOLD =
  "278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611," +
  "975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556," +
  "333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584,0," +
  "556,0,278,556,500,1000,556,556,333,1000,667,333,1000,0,611,0,0,278,278,500,500,350,556,1000,333,1000,556,333,944,0,500,667," +
  "278,333,556,556,556,556,280,556,333,737,370,556,584,333,737,333,400,584,333,333,333,611,556,278,333,333,365,556,834,834,834,611," +
  "722,722,722,722,722,722,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611," +
  "556,556,556,556,556,556,889,556,556,556,556,556,278,278,278,278,611,611,611,611,611,611,611,584,611,611,611,611,611,556,611,556";
export type Font = "F1" | "F2" | "F3";
let widthTables: Record<"F1" | "F2", number[]> | undefined;
const widthsOf = (font: "F1" | "F2") =>
  (widthTables ??= { F1: HELVETICA.split(",").map(Number), F2: HELVETICA_BOLD.split(",").map(Number) })[font];

// Unicode → Windows-1252 for the characters outside Latin-1.
const WIN_ANSI = new Map<number, number>([
  [0x20ac, 128], [0x201a, 130], [0x0192, 131], [0x201e, 132], [0x2026, 133], [0x2020, 134], [0x2021, 135],
  [0x02c6, 136], [0x2030, 137], [0x0160, 138], [0x2039, 139], [0x0152, 140], [0x017d, 142], [0x2018, 145],
  [0x2019, 146], [0x201c, 147], [0x201d, 148], [0x2022, 149], [0x2013, 150], [0x2014, 151], [0x02dc, 152],
  [0x2122, 153], [0x0161, 154], [0x203a, 155], [0x0153, 156], [0x017e, 158], [0x0178, 159],
]);
/** One byte per character; what WinAnsi lacks prints as "?" (the attached data keeps it exact). */
export function winAnsi(text: string) {
  let out = "";
  for (const char of text.replace(/[\t\r\n]+/g, " ").replaceAll("→", "->").replaceAll("↔", "<->")) {
    const code = char.codePointAt(0)!;
    const byte =
      (code >= 32 && code < 127) || (code >= 160 && code <= 255) ? code : (WIN_ANSI.get(code) ?? 63);
    out += String.fromCharCode(byte);
  }
  return out;
}
export function width(encoded: string, font: Font, size: number) {
  if (font === "F3") return encoded.length * 0.6 * size;
  const table = widthsOf(font);
  let total = 0;
  for (let i = 0; i < encoded.length; i++) total += table[encoded.charCodeAt(i) - 32] || 556;
  return (total * size) / 1000;
}
/** Lines of at most `max` points; a word longer than a line (a hash) breaks anywhere. */
export function wrap(text: string, font: Font, size: number, max: number): string[] {
  const lines: string[] = [];
  let line = "";
  const fits = (s: string) => width(s, font, size) <= max;
  for (const word of winAnsi(text).split(" ")) {
    const next = line ? `${line} ${word}` : word;
    if (fits(next)) {
      line = next;
      continue;
    }
    if (line) lines.push(line);
    line = "";
    let rest = word;
    while (rest && !fits(rest)) {
      let cut = 1;
      while (cut < rest.length && fits(rest.slice(0, cut + 1))) cut++;
      lines.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    line = rest;
  }
  if (line || !lines.length) lines.push(line);
  return lines;
}
export const pdfString = (encoded: string) =>
  `(${encoded.replace(/[\\()]/g, (c) => `\\${c}`).replace(/[\x80-\xff]/g, (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, "0")}`)})`;
export const num = (value: number) => {
  const fixed = value.toFixed(2);
  return fixed.includes(".") ? fixed.replace(/\.?0+$/, "") : fixed;
};

// ---------------------------------------------------------------------------------------------
// Layout: A4 pages, a cursor that moves down and starts a new page when the next block won't fit.

export const PAGE = { width: 595.28, height: 841.89, left: 42, right: 42, top: 50, bottom: 58 };
export const CONTENT = PAGE.width - PAGE.left - PAGE.right;
export type Color = readonly [number, number, number];
export const INK: Color = [0.1, 0.14, 0.2];
export const MUTED: Color = [0.37, 0.43, 0.51];
export const RULE: Color = [0.84, 0.87, 0.91];
export const FILL: Color = [0.95, 0.96, 0.98];
export const ACCENT: Color = [0.09, 0.39, 0.85];
export const DANGER: Color = [0.72, 0.11, 0.11];
export const BOX: Color = [0.93, 0.96, 1];
export const rgb = (c: Color) => c.map(num).join(" ");

/**
 * A picture for a page: 8-bit DeviceRGB rows and, for its transparency, 8-bit alpha rows (a soft
 * mask), each Flate-compressed with no predictor. The writer embeds each image once, however many
 * times its pages draw it.
 */
export interface PdfImage {
  width: number;
  height: number;
  color: Uint8Array;
  alpha?: Uint8Array;
}

export interface Page {
  ops: string[];
  links: { rect: [number, number, number, number]; uri: string }[];
  /** The images its operators draw, by name: `/Im0` is the first. */
  images?: PdfImage[];
  /** The constant opacities its operators set, by name: `/GS0` is the first. */
  opacities?: number[];
}

export class Layout {
  pages: Page[] = [];
  y = 0;
  constructor() {
    this.page();
  }
  get current() {
    return this.pages[this.pages.length - 1];
  }
  page() {
    this.pages.push({ ops: [], links: [] });
    this.y = PAGE.height - PAGE.top;
  }
  /** Room for `height` more points on this page, or a new page. */
  need(height: number) {
    if (this.y - height < PAGE.bottom) this.page();
  }
  text(x: number, y: number, encoded: string, font: Font, size: number, color: Color = INK) {
    this.current.ops.push(`BT /${font} ${num(size)} Tf ${rgb(color)} rg ${num(x)} ${num(y)} Td ${pdfString(encoded)} Tj ET`);
  }
  line(x1: number, y1: number, x2: number, y2: number, color: Color = RULE, weight = 0.6) {
    this.current.ops.push(`${rgb(color)} RG ${num(weight)} w ${num(x1)} ${num(y1)} m ${num(x2)} ${num(y2)} l S`);
  }
  rect(x: number, y: number, w: number, h: number, color: Color) {
    this.current.ops.push(`${rgb(color)} rg ${num(x)} ${num(y)} ${num(w)} ${num(h)} re f`);
  }
  /** `picture` drawn into the `w` by `h` box whose lower left corner is at (`x`, `y`). */
  image(picture: PdfImage, x: number, y: number, w: number, h: number, opacity = 1) {
    const page = this.current;
    const images = (page.images ??= []);
    let index = images.indexOf(picture);
    if (index < 0) index = images.push(picture) - 1;
    let state = "";
    if (opacity < 1) {
      const opacities = (page.opacities ??= []);
      let g = opacities.indexOf(opacity);
      if (g < 0) g = opacities.push(opacity) - 1;
      state = `/GS${g} gs `;
    }
    page.ops.push(`q ${state}${num(w)} 0 0 ${num(h)} ${num(x)} ${num(y)} cm /Im${index} Do Q`);
  }
  /** Wrapped text that may continue on the next page. */
  paragraph(
    text: string,
    {
      font = "F1",
      size = 8.8,
      color = INK,
      indent = 0,
      leading = size * 1.38,
      bullet = false,
    }: { font?: Font; size?: number; color?: Color; indent?: number; leading?: number; bullet?: boolean } = {},
  ) {
    const x = PAGE.left + indent + (bullet ? 10 : 0);
    for (const [i, line] of wrap(text, font, size, CONTENT - indent - (bullet ? 10 : 0)).entries()) {
      this.need(leading);
      this.y -= leading;
      if (bullet && i === 0) this.text(PAGE.left + indent + 1, this.y, winAnsi("•"), font, size, MUTED);
      this.text(x, this.y, line, font, size, color);
    }
  }
  space(points: number) {
    this.y -= points;
  }
  heading(text: string, keep = 40) {
    this.space(16);
    this.need(20 + keep);
    this.y -= 11;
    this.text(PAGE.left, this.y, winAnsi(text), "F2", 11);
    this.y -= 6;
    this.line(PAGE.left, this.y, PAGE.left + CONTENT, this.y);
    this.y -= 2;
  }
}

// ---------------------------------------------------------------------------------------------
// The file.

export const ascii = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0));

export class PdfFile {
  private chunks: Uint8Array[] = [];
  private length = 0;
  private offsets: number[] = [];
  write(data: string | Uint8Array) {
    const bytes = typeof data === "string" ? ascii(data) : data;
    this.chunks.push(bytes);
    this.length += bytes.length;
  }
  object(id: number, body: string, stream?: Uint8Array) {
    this.offsets[id] = this.length;
    if (!stream) return this.write(`${id} 0 obj\n${body}\nendobj\n`);
    this.write(`${id} 0 obj\n${body}\nstream\n`);
    this.write(stream);
    this.write("\nendstream\nendobj\n");
  }
  finish(trailer: string) {
    const start = this.length;
    const count = this.offsets.length;
    let xref = `xref\n0 ${count}\n0000000000 65535 f \n`;
    for (let id = 1; id < count; id++) xref += `${String(this.offsets[id]).padStart(10, "0")} 00000 n \n`;
    this.write(`${xref}trailer\n<< /Size ${count} ${trailer} >>\nstartxref\n${start}\n%%EOF\n`);
    const out = new Uint8Array(this.length);
    let at = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  }
}

// ---------------------------------------------------------------------------------------------
// Reading.

export async function inflate(data: Uint8Array, max: number): Promise<Uint8Array | undefined> {
  const Decompression = (globalThis as { DecompressionStream?: typeof DecompressionStream }).DecompressionStream;
  if (!Decompression) return undefined;
  try {
    const reader = new Blob([data as BlobPart]).stream().pipeThrough(new Decompression("deflate")).getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > max) {
        await reader.cancel();
        return undefined;
      }
      parts.push(value);
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const part of parts) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  } catch {
    return undefined;
  }
}

/** Each stream's dictionary and raw bytes, found by scanning for the `stream` keyword. */
export function* pdfStreams(bytes: Uint8Array, text: string) {
  const keyword = /\bstream(?:\r\n|\n)/g;
  for (let match; (match = keyword.exec(text)); ) {
    let end = match.index - 1;
    while (end > 0 && /\s/.test(text[end])) end--;
    if (text[end] !== ">" || text[end - 1] !== ">") continue;
    // Back to the `<<` that opens this dictionary.
    let depth = 0,
      start = -1;
    for (let k = end; k > 0 && end - k < 65536; ) {
      if (text[k] === ">" && text[k - 1] === ">") {
        depth++;
        k -= 2;
      } else if (text[k] === "<" && text[k - 1] === "<") {
        if (--depth === 0) {
          start = k - 1;
          break;
        }
        k -= 2;
      } else k--;
    }
    if (start < 0) continue;
    const dict = text.slice(start, end + 1);
    const from = match.index + match[0].length;
    const declared = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dict);
    let to = -1;
    if (declared) {
      const candidate = from + Number(declared[1]);
      if (/^\s*endstream/.test(text.slice(candidate, candidate + 24))) to = candidate;
    }
    if (to < 0) {
      to = text.indexOf("endstream", from);
      if (to < 0) continue;
      if (text[to - 1] === "\n") to--;
      if (text[to - 1] === "\r") to--;
    }
    keyword.lastIndex = to;
    yield { dict, data: bytes.subarray(from, to) };
  }
}

/**
 * The contents of every stream of at most `max` bytes, uncompressed or Flate-compressed (as tools
 * that re-save a PDF write them). `budget` bounds what compressed streams may inflate to in all,
 * so a hostile file can't make this loop endless.
 */
export async function* pdfStreamContents(bytes: Uint8Array, max: number, budget = 4 * 1024 * 1024) {
  const text = new TextDecoder("latin1").decode(bytes);
  for (const { dict, data } of pdfStreams(bytes, text)) {
    const filter = /\/Filter\s*(\[[^\]]*\]|\/[A-Za-z0-9]+)/.exec(dict)?.[1].replace(/[[\]\s]/g, "");
    let content: Uint8Array | undefined;
    if (!filter) content = data;
    else if (filter === "/FlateDecode" && !/\/DecodeParms/.test(dict) && budget > 0) {
      content = await inflate(data, Math.min(max, budget));
      budget -= content?.length ?? data.length;
    }
    if (content && content.length <= max) yield content;
  }
}

/** The file starts like a PDF (the header may follow up to 1 KB of other bytes). */
export function isPdf(bytes: Uint8Array) {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 1024));
  return !/^(\xef\xbb\xbf)?\s*\{/.test(head) && head.includes("%PDF-");
}

// ---------------------------------------------------------------------------------------------
// A whole document: pages, the information dictionary and one attached file.

/** `D:YYYYMMDDHHmmSSZ` for a time in seconds. */
export const pdfDate = (seconds: number) =>
  `D:${new Date(seconds * 1000).toISOString().slice(0, 19).replace(/[-T:]/g, "")}Z`;

export interface PdfAttachment {
  /** The file's name inside the PDF. */
  name: string;
  /** Its media type, such as `application/json`. */
  type: string;
  data: Uint8Array;
  description: string;
  /** When it was made, in seconds. */
  modified: number;
}

/**
 * `pages` as a PDF. `info` is the body of the document information dictionary. The attachment is
 * listed in the catalog's `/EmbeddedFiles` name tree and as associated data (`/AF`, as in PDF/A-3).
 * `comments` are the lines after the header; the default marks the file as binary, as the
 * specification recommends. `id` is the file identifier, in hex.
 */
export function writePdf(
  pages: Page[],
  options: { info: string; attachment: PdfAttachment; id: string; comments?: string[] },
): Uint8Array {
  const { info, attachment, id, comments = ["\xe2\xe3\xcf\xd3"] } = options;
  const file = new PdfFile();
  file.write(`%PDF-1.7\n${comments.map((comment) => `%${comment}\n`).join("")}`);
  const CATALOG = 1, PAGES = 2, INFO = 3, FONTS = 4, DATA = 7, SPEC = 8, FIRST = 9;
  let next = FIRST;
  const pageIds = pages.map((page) => {
    const id = next;
    next += 2 + page.links.length;
    return id;
  });
  // Each image once, after the pages: its XObject, then its soft mask.
  const imageIds = new Map<PdfImage, number>();
  for (const page of pages)
    for (const image of page.images ?? [])
      if (!imageIds.has(image)) {
        imageIds.set(image, next);
        next += image.alpha ? 2 : 1;
      }
  const name = pdfString(attachment.name);
  file.object(
    CATALOG,
    `<< /Type /Catalog /Pages ${PAGES} 0 R /Names << /EmbeddedFiles << /Names [${name} ${SPEC} 0 R] >> >> /AF [${SPEC} 0 R] /Lang (en) /ViewerPreferences << /DisplayDocTitle true >> >>`,
  );
  file.object(PAGES, `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`);
  file.object(INFO, `<< ${info} >>`);
  (["Helvetica", "Helvetica-Bold", "Courier"] as const).forEach((font, i) =>
    file.object(FONTS + i, `<< /Type /Font /Subtype /Type1 /BaseFont /${font} /Encoding /WinAnsiEncoding >>`),
  );
  const { data } = attachment;
  file.object(
    DATA,
    `<< /Type /EmbeddedFile /Subtype /${attachment.type.replace("/", "#2F")} /Params << /Size ${data.length} /ModDate (${pdfDate(attachment.modified)}) >> /Length ${data.length} >>`,
    data,
  );
  file.object(
    SPEC,
    `<< /Type /Filespec /F ${name} /UF ${name} /Desc ${pdfString(winAnsi(attachment.description))} /AFRelationship /Data /EF << /F ${DATA} 0 R /UF ${DATA} 0 R >> >>`,
  );
  pages.forEach((page, i) => {
    const id = pageIds[i];
    const links = page.links.map((_, j) => id + 2 + j);
    const annots = links.length ? ` /Annots [${links.map((l) => `${l} 0 R`).join(" ")}]` : "";
    const xobjects = page.images?.length
      ? ` /XObject << ${page.images.map((image, j) => `/Im${j} ${imageIds.get(image)} 0 R`).join(" ")} >>`
      : "";
    const states = page.opacities?.length
      ? ` /ExtGState << ${page.opacities.map((o, j) => `/GS${j} << /CA ${num(o)} /ca ${num(o)} >>`).join(" ")} >>`
      : "";
    file.object(
      id,
      `<< /Type /Page /Parent ${PAGES} 0 R /MediaBox [0 0 ${num(PAGE.width)} ${num(PAGE.height)}] /Resources << /Font << /F1 ${FONTS} 0 R /F2 ${FONTS + 1} 0 R /F3 ${FONTS + 2} 0 R >>${xobjects}${states} >> /Contents ${id + 1} 0 R${annots} >>`,
    );
    const content = ascii(page.ops.join("\n"));
    file.object(id + 1, `<< /Length ${content.length} >>`, content);
    page.links.forEach((link, j) =>
      file.object(
        links[j],
        `<< /Type /Annot /Subtype /Link /Rect [${link.rect.map(num).join(" ")}] /Border [0 0 0] /A << /S /URI /URI ${pdfString(link.uri)} >> >>`,
      ),
    );
  });
  for (const [image, id] of imageIds) {
    const size = `/Width ${image.width} /Height ${image.height} /BitsPerComponent 8 /Filter /FlateDecode`;
    const mask = image.alpha ? ` /SMask ${id + 1} 0 R` : "";
    file.object(
      id,
      `<< /Type /XObject /Subtype /Image ${size} /ColorSpace /DeviceRGB${mask} /Length ${image.color.length} >>`,
      image.color,
    );
    if (image.alpha)
      file.object(
        id + 1,
        `<< /Type /XObject /Subtype /Image ${size} /ColorSpace /DeviceGray /Length ${image.alpha.length} >>`,
        image.alpha,
      );
  }
  return file.finish(`/Root ${CATALOG} 0 R /Info ${INFO} 0 R /ID [<${id}> <${id}>]`);
}

/**
 * Translates the landing page's HTML at build time, so each language reads without JavaScript.
 * A message is an element's own text with the elements inside it numbered: "Go to app <0>↗</0>".
 * `translate="no"` leaves an element in English; `data-context` gives its text a key of its own. It reads our own HTML only: every element is
 * closed and no attribute value holds a ">".
 */
import { placeholders, type Catalog } from "../shared/i18n/core.ts";

type Element = {
  tag: string;
  /** The opening tag as written. */
  open: string;
  children: (Element | string)[];
  /** The closing tag as written; empty for an element without one. */
  close: string;
};
const VOID =
  /^(area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/;
/** Moved as a whole, never opened inside a message. */
const OPAQUE =
  /^(svg|canvas|script|style|select|textarea|button|details|form|picture)$/;
/** Only inline elements are part of a sentence; blocks are messages of their own. */
const INLINE =
  /^(a|abbr|b|bdi|br|cite|code|em|i|img|kbd|mark|q|s|small|span|strong|sub|sup|svg|time|u|wbr)$/;
const ATTRIBUTE =
  /\s(aria-label|aria-description|alt|title|placeholder)="([^"]*)"/g;
const META =
  /(?:name|property)="(?:description|og:title|og:description|og:image:alt|twitter:title|twitter:description|twitter:image:alt)"/;

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  nbsp: " ",
  apos: "'",
};
const decode = (text: string) =>
  text.replace(/&(\w+|#\d+);/g, (whole, name: string) =>
    name.startsWith("#")
      ? String.fromCodePoint(Number(name.slice(1)))
      : (ENTITIES[name] ?? whole),
  );
const encode = (text: string) =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
const prose = (text: string) => /\p{L}{2}/u.test(text);
const squash = (text: string) => text.replace(/[ \n\t]+/g, " ");

function parse(html: string): Element {
  const root: Element = { tag: "", open: "", children: [], close: "" };
  const stack = [root];
  const token =
    /<!--[\s\S]*?-->|<!doctype[^>]*>|<(script|style)\b[^>]*>[\s\S]*?<\/\1>|<\/[\w-]+\s*>|<[\w-]+(?:"[^"]*"|[^">])*>|[^<]+/gi;
  for (const [text] of html.matchAll(token)) {
    const parent = stack[stack.length - 1];
    const name = /^<([\w-]+)/.exec(text)?.[1].toLowerCase();
    if (text.startsWith("</")) {
      const closing = /^<\/([\w-]+)/.exec(text)![1].toLowerCase();
      if (parent.tag !== closing)
        throw new Error(`Landing HTML: </${closing}> closes <${parent.tag}>`);
      parent.close = text;
      stack.pop();
    } else if (!name || name === "script" || name === "style")
      parent.children.push(text);
    else {
      const element = { tag: name, open: text, children: [], close: "" };
      parent.children.push(element);
      if (!VOID.test(name) && !text.endsWith("/>")) stack.push(element);
    }
  }
  if (stack.length > 1)
    throw new Error(
      `Landing HTML: <${stack[stack.length - 1].tag}> is not closed`,
    );
  return root;
}

const isMarkup = (text: string) => text.startsWith("<");
const write = (node: Element | string): string =>
  typeof node === "string"
    ? node
    : node.open + node.children.map(write).join("") + node.close;

/** An element's text as a message, with the elements it numbers. */
function message(element: Element) {
  const parts: Element[] = [];
  const read = (node: Element | string): string => {
    if (typeof node === "string") return isMarkup(node) ? "" : decode(node);
    const number = parts.push(node) - 1;
    return OPAQUE.test(node.tag) || !node.children.length
      ? `<${number}/>`
      : `<${number}>${node.children.map(read).join("")}</${number}>`;
  };
  const text = squash(element.children.map(read).join(""));
  return {
    text: text.trim(),
    parts,
    lead: /^ /.test(text),
    trail: / $/.test(text),
  };
}

const tags = (text: string) =>
  [...text.matchAll(/<\/?\d+\/?>/g)].map(String).sort().join();

/** Every message of a page, in order. */
export function messages(html: string): string[] {
  const found: string[] = [];
  localize(html, {}, (key) => void found.push(key));
  return [...new Set(found)];
}

export function localize(
  html: string,
  catalog: Catalog,
  onMessage: (key: string) => void = () => {},
): string {
  const find = (key: string) => {
    onMessage(key);
    const value = Object.hasOwn(catalog, key) ? catalog[key] : undefined;
    return typeof value === "string" &&
      value &&
      tags(value) === tags(key) &&
      placeholders(value).join() === placeholders(key).join()
      ? value
      : undefined;
  };
  const attributes = (open: string) => {
    const opened = open.replace(
      ATTRIBUTE,
      (whole, name: string, value: string) => {
        const found = prose(value) && find(squash(decode(value)).trim());
        return found ? ` ${name}="${encode(found)}"` : whole;
      },
    );
    if (!/^<meta/i.test(open) || !META.test(open)) return opened;
    return opened.replace(
      /(\scontent=")([^"]*)"/,
      (whole, start: string, value: string) => {
        const found = find(squash(decode(value)).trim());
        return found ? `${start}${encode(found)}"` : whole;
      },
    );
  };
  /** An untranslated sentence stays whole in English; only its elements' attributes translate. */
  const shell = (node: Element | string): string =>
    typeof node === "string"
      ? node
      : OPAQUE.test(node.tag)
        ? visit(node)
        : attributes(node.open) +
          node.children.map(shell).join("") +
          node.close;
  const visit = (node: Element | string): string => {
    if (typeof node === "string") return node;
    if (/\stranslate="no"/.test(node.open)) return write(node);
    const open = attributes(node.open);
    const { close } = node;
    const own = node.children.some(
      (child) =>
        typeof child === "string" && !isMarkup(child) && prose(decode(child)),
    );
    const sentence = node.children.every(
      (child) => typeof child === "string" || INLINE.test(child.tag),
    );
    if (!own || !sentence)
      return open + node.children.map(visit).join("") + close;
    const { text, parts, lead, trail } = message(node);
    const context = /\sdata-context="([^"]*)"/.exec(node.open)?.[1];
    const found = find(context ? `${context}|${text}` : text);
    if (found === undefined)
      return open + node.children.map(shell).join("") + close;
    const build = (value: string): string => {
      const pattern = /<(\d+)\/>|<(\d+)>([\s\S]*?)<\/\2>/g;
      let built = "";
      let at = 0;
      for (const match of value.matchAll(pattern)) {
        const part = parts[Number(match[1] ?? match[2])];
        built += encode(value.slice(at, match.index));
        built +=
          match[1] !== undefined
            ? visit(part)
            : attributes(part.open) + build(match[3]) + part.close;
        at = match.index + match[0].length;
      }
      return built + encode(value.slice(at));
    };
    return open + (lead ? " " : "") + build(found) + (trail ? " " : "") + close;
  };
  return parse(html).children.map(visit).join("");
}

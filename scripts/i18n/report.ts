// Lists what each language is missing, without failing: languages never block a push.
//   npm --prefix apps/shared run i18n                    missing, unused and malformed translations,
//                                                        and text outside t()
//   npm --prefix apps/shared run i18n -- --locale ru     one language, as JSON of English to fill in
//   npm --prefix apps/shared run i18n -- --summary       counts only (the pre-push hook prints these)
//   npm --prefix apps/shared run i18n -- keep "A" "B"    English changed but its meaning didn't:
//                                                        keep the translations
// Not a just recipe: justfiles are pinned inputs of the production build.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { messages as pageMessages } from "../../apps/landing/localize.ts";
import { HERO } from "../../apps/landing/pages.ts";
import {
  contextKey,
  LOCALES,
  placeholders,
  pluralKey,
  type Catalog,
} from "../../apps/shared/i18n/core.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { parseSync } = createRequire(root + "config/npm/package.json")("vite");
const catalogs = root + "apps/shared/i18n/locales/";
type Node = { type: string; start: number; [key: string]: unknown };
export type Found = { key: string; forms: string[]; at: string };
/** Attributes and props that hold text a person reads. */
const COPY =
  /^(aria-(label|description|valuetext|roledescription)|label|title|placeholder|description|subtitle|alt|heading|hint|balanceLabel)$/;
const prose = (text: string) => /\p{L}{2}/u.test(text);

/** The literal value of a node, or undefined. `"a" + "b"` counts. */
function literal(node: Node | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === "Literal")
    return typeof node.value === "string" ? node.value : undefined;
  if (node.type === "TemplateLiteral") {
    const quasis = node.quasis as { value: { cooked: string } }[];
    return quasis.length === 1 ? quasis[0].value.cooked : undefined;
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    const left = literal(node.left as Node);
    const right = literal(node.right as Node);
    return left === undefined || right === undefined ? undefined : left + right;
  }
}

/** English with its values numbered, as `say()` matches it: "Wrong network: {0}". */
function numbered(node: Node | undefined): string | undefined {
  let count = 0;
  const read = (part: Node): string => {
    const text = literal(part);
    if (text !== undefined) return text;
    if (part.type === "TemplateLiteral") {
      const quasis = part.quasis as { value: { cooked: string } }[];
      const inner = part.expressions as Node[];
      return quasis
        .map(
          (quasi, index) =>
            quasi.value.cooked + (index < inner.length ? `{${count++}}` : ""),
        )
        .join("");
    }
    if (part.type === "BinaryExpression" && part.operator === "+")
      return read(part.left as Node) + read(part.right as Node);
    return `{${count++}}`;
  };
  if (!node) return undefined;
  const text = read(node);
  return prose(text.replace(/\{\d+\}/g, "")) ? text : undefined;
}

export function extract(file: string, source: string) {
  const messages: Found[] = [];
  const problems: string[] = [];
  const bare: string[] = [];
  const at = (node: Node) =>
    `${file}:${source.slice(0, node.start).split("\n").length}`;
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(walk);
    if (!value || typeof value !== "object") return;
    const node = value as Node;
    if (node.type === "CallExpression") {
      const callee = node.callee as Node;
      const args = node.arguments as Node[];
      const name = callee.type === "Identifier" ? callee.name : undefined;
      if (name === "en") {
        const text = literal(args[0]);
        const context = args[1] ? literal(args[1]) : undefined;
        if (text === undefined || (args[1] && context === undefined))
          problems.push(`${at(node)} en() needs literal text`);
        else
          messages.push({
            key: contextKey(text, context),
            forms: [text],
            at: at(node),
          });
      } else if (name === "t") {
        const text = literal(args[0]);
        const context = args[2] ? literal(args[2]) : undefined;
        if (text === undefined || (args[2] && context === undefined))
          problems.push(`${at(node)} ${name}() needs literal text`);
        else
          messages.push({
            key: contextKey(text, context),
            forms: [text],
            at: at(node),
          });
      } else if (name === "plural") {
        const one = literal(args[1]);
        const other = literal(args[2]);
        if (one === undefined || other === undefined)
          problems.push(`${at(node)} plural() needs literal texts`);
        else
          messages.push({
            key: pluralKey(one, other),
            forms: [one, other],
            at: at(node),
          });
      }
    }
    const tagged =
      node.type === "TaggedTemplateExpression" &&
      (node.tag as Node).name === "en";
    if (tagged) {
      const text = numbered(node.quasi as Node);
      if (text) messages.push({ key: text, forms: [text], at: at(node) });
      else problems.push(`${at(node)} en has no text of its own`);
    }
    if (
      node.type === "NewExpression" &&
      /Error$/.test(String((node.callee as Node).name))
    ) {
      const args = node.arguments as Node[];
      // The message, not a code beside it.
      const texts = args.map(numbered).filter((found) => found !== undefined);
      const text = texts.find((found) => / /.test(found)) ?? texts[0];
      if (text) messages.push({ key: text, forms: [text], at: at(node) });
    }
    if (
      node.type === "JSXOpeningElement" &&
      (node.name as Node).name === "Rich"
    ) {
      const prop = (name: string) => {
        const found = (node.attributes as Node[]).find(
          (item) => (item.name as Node | undefined)?.name === name,
        );
        const value = found?.value as Node | undefined;
        return literal(
          value?.type === "JSXExpressionContainer"
            ? (value.expression as Node)
            : value,
        );
      };
      const text = prop("text");
      if (text === undefined)
        problems.push(`${at(node)} Rich needs literal text`);
      else
        messages.push({
          key: contextKey(text, prop("context")),
          forms: [text],
          at: at(node),
        });
    }
    if (node.type === "JSXText" && prose(node.value as string))
      bare.push(
        `${at(node)} ${(node.value as string).trim().replace(/\s+/g, " ")}`,
      );
    if (node.type === "JSXAttribute") {
      const text = literal(node.value as Node | undefined);
      if (text && prose(text) && COPY.test(String((node.name as Node).name)))
        bare.push(`${at(node)} ${text}`);
    }
    for (const key in node) if (key !== "parent") walk(node[key]);
  };
  const parsed = parseSync(file, source);
  if (parsed.errors.length) problems.push(`${file} does not parse`);
  walk(parsed.program);
  return { messages, problems, bare };
}

/** Why a translation can't be used for its English, or undefined. */
export function malformed(
  forms: string[],
  translation: Catalog[string],
  locale: string,
): string | undefined {
  const wanted = new Set(forms.flatMap(placeholders));
  const texts =
    typeof translation === "string"
      ? [translation]
      : Object.values(translation);
  if (forms.length > 1 !== (typeof translation !== "string"))
    return "plural forms don't match the English";
  if (typeof translation !== "string") {
    const need = new Intl.PluralRules(locale).resolvedOptions()
      .pluralCategories;
    const lost = need.filter((form) => !translation[form as "other"]);
    if (lost.length) return `missing plural forms: ${lost.join(", ")}`;
  }
  for (const text of texts) {
    if (!text) return "empty";
    const has = placeholders(text as string);
    if (has.some((name) => !wanted.has(name)) || has.length !== wanted.size)
      return `placeholders should be ${[...wanted].join(", ") || "none"}`;
  }
}

const files = () =>
  execFileSync(
    "git",
    [
      "ls-files",
      "-co",
      "--exclude-standard",
      "apps/web/src",
      "apps/shared",
      "apps/landing",
    ],
    { cwd: root, encoding: "utf8" },
  )
    .split("\n")
    .filter(
      (file) =>
        /\.tsx?$/.test(file) &&
        !/\.(test|spec)\.|\/e2e\/|\/vendor\/|test-storage-setup|playwright|vite\.config|i18n\/core\.ts$/.test(
          file,
        ),
    );

/** The files the landing page bundles. Their texts go in landing.json, which the app loads too. */
function landingFiles(): Set<string> {
  const found = new Set<string>();
  const add = (file: string) => {
    if (found.has(file)) return;
    found.add(file);
    const source = readFileSync(root + file, "utf8");
    for (const [, path] of source.matchAll(
      /(?:from|import\()\s*"(\.{1,2}\/[^"]+)"/g,
    )) {
      const base = join(dirname(file), path);
      const next = [base, base + ".ts", base + ".tsx"].find(
        (name) => /\.tsx?$/.test(name) && existsSync(root + name),
      );
      if (next && /^apps\//.test(next)) add(next);
    }
  };
  add("apps/landing/main.ts");
  return found;
}

const sdkFiles = () =>
  execFileSync("git", ["ls-files", "seal-pool/packages/sdk/src"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\n")
    .filter((file) => file.endsWith(".ts") && !file.includes(".test."));

/** Files whose sentences StatementView shows; the rest of statementPdf.ts only draws the PDF. */
const SHOWN = /\/stark\/(statement|statementPdf)\.ts$/;
export function sdkMessages(file: string, source: string): Found[] {
  const errors = extract(file, source).messages;
  if (!SHOWN.test(file)) return errors;
  const end = source.indexOf("\ninterface Cell");
  const found: Found[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(walk);
    if (!value || typeof value !== "object") return;
    const node = value as Node;
    if (node.type === "ImportDeclaration" || /^TS/.test(node.type)) return;
    // plural(n, "note"): a count inside a sentence, which say() translates by itself.
    if (
      node.type === "CallExpression" &&
      (node.callee as Node).name === "plural"
    ) {
      const [, one, many] = node.arguments as Node[];
      const single = literal(one);
      if (single) {
        const forms = [`# ${single}`, `# ${literal(many) ?? `${single}s`}`];
        found.push({
          key: pluralKey(forms[0], forms[1]),
          forms,
          at: `${file}:${source.slice(0, node.start).split("\n").length}`,
        });
      }
      return;
    }
    if (node.type === "Literal" || node.type === "TemplateLiteral") {
      const text = numbered(node);
      // A sentence: words with a space between them, not a key, a type string or a format.
      if (
        text &&
        (end < 0 || node.start < end) &&
        /\p{L}{2,} [\p{L}{]/u.test(text) &&
        !/^event |^[a-z]+\(|^\w+\([^)]*\)$/.test(text)
      )
        found.push({
          key: text,
          forms: [text],
          at: `${file}:${source.slice(0, node.start).split("\n").length}`,
        });
      if (node.type === "TemplateLiteral") walk(node.expressions);
      return;
    }
    for (const key in node) walk(node[key]);
  };
  walk(parseSync(file, source).program);
  return [...errors, ...found];
}

const parts = (locale: string) => {
  try {
    return readdirSync(catalogs + locale)
      .filter((name) => name.endsWith(".json"))
      .map((name) => `${catalogs}${locale}/${name}`);
  } catch {
    return [];
  }
};
const read = (path: string) =>
  JSON.parse(readFileSync(path, "utf8")) as Catalog;

function main(args: string[]) {
  const others = LOCALES.filter(({ locale }) => locale !== "en");
  if (args[0] === "keep") {
    const [, old, now] = args;
    if (!old || !now) throw new Error('Use: keep "Old English" "New English"');
    let kept = 0;
    for (const { locale } of others)
      for (const path of parts(locale)) {
        const catalog = read(path);
        if (!Object.hasOwn(catalog, old)) continue;
        const next = Object.entries(catalog).map(
          ([key, value]) => [key === old ? now : key, value] as const,
        );
        writeFileSync(path, format(Object.fromEntries(next)));
        kept++;
      }
    console.log(`Kept ${kept} translations.`);
    return;
  }
  const messages = new Map<string, Found>();
  const landing = new Set<string>();
  const onLanding = landingFiles();
  const problems: string[] = [];
  const bare: string[] = [];
  for (const file of files()) {
    const found = extract(file, readFileSync(root + file, "utf8"));
    for (const message of found.messages) {
      if (!messages.has(message.key)) messages.set(message.key, message);
      if (onLanding.has(file)) landing.add(message.key);
    }
    problems.push(...found.problems);
    bare.push(...found.bare);
  }
  // The SDK stays English; say() shows its errors, and the account statement's texts, translated.
  for (const file of sdkFiles())
    for (const message of sdkMessages(file, readFileSync(root + file, "utf8")))
      if (!messages.has(message.key)) messages.set(message.key, message);
  const home = readFileSync(root + "apps/landing/index.html", "utf8");
  for (const key of pageMessages(home)) {
    if (key === HERO) continue;
    landing.add(key);
    if (!messages.has(key))
      messages.set(key, { key, forms: [key], at: "apps/landing/index.html" });
  }
  const catalogFor = (key: string) =>
    landing.has(key) ? "landing.json" : "app.json";
  const only = args[args.indexOf("--locale") + 1];
  for (const { locale } of others) {
    const catalog = new Map(
      parts(locale).flatMap((path) => Object.entries(read(path))),
    );
    const missing = [...messages.values()].filter(
      ({ key }) => !catalog.has(key),
    );
    if (args.includes("--locale")) {
      if (locale === only)
        console.log(
          JSON.stringify(
            missing.map(({ key, at }) => ({
              english: key,
              catalog: catalogFor(key),
              at,
            })),
            null,
            1,
          ),
        );
      continue;
    }
    const unused = [...catalog.keys()].filter((key) => !messages.has(key));
    const broken = [...catalog].flatMap(([key, value]) => {
      const why =
        messages.has(key) && malformed(messages.get(key)!.forms, value, locale);
      return why ? [`  ${key}: ${why}`] : [];
    });
    console.log(
      `${locale}: ${messages.size - missing.length}/${messages.size} translated, ${unused.length} unused, ${broken.length} malformed`,
    );
    if (args.includes("--summary")) continue;
    for (const { key, at } of missing)
      console.log(`  missing ${catalogFor(key)} ${at} ${key}`);
    for (const key of unused) console.log(`  unused ${key}`);
    broken.forEach((line) => console.log(line));
  }
  if (args.includes("--locale")) return;
  console.log(
    `${bare.length} texts outside t(), ${problems.length} unreadable calls`,
  );
  if (args.includes("--summary")) return;
  for (const line of [...problems, ...bare]) console.log("  " + line);
}

/** One entry per line, sorted, so parallel branches rarely conflict. */
export const format = (catalog: Catalog) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(catalog).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
    null,
    2,
  ) + "\n";

if (process.argv[1] === fileURLToPath(import.meta.url))
  main(process.argv.slice(2));

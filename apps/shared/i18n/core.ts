/**
 * Translation for the app and the landing page. The English text in the code is the key:
 * `t("Swap {amount}", { amount })`. A changed English text no longer matches its old translation,
 * so the new English shows until it is translated; an outdated translation never does.
 * Run `npm --prefix apps/shared run i18n` to list what each language is missing.
 *
 * Plain TypeScript without imports: Node runs it directly and workers can load it.
 */
export const LOCALES = [
  { locale: "en", name: "English" },
  { locale: "zh-CN", name: "简体中文" },
  { locale: "ru", name: "Русский" },
  { locale: "es", name: "Español" },
  { locale: "pt-BR", name: "Português" },
  { locale: "ko", name: "한국어" },
  { locale: "ja", name: "日本語" },
  { locale: "tr", name: "Türkçe" },
] as const;
export type Locale = (typeof LOCALES)[number]["locale"];
export const isLocale = (value: unknown): value is Locale =>
  LOCALES.some((entry) => entry.locale === value);

/** Plural forms by CLDR category, with `#` for the number. English needs `one` and `other`. */
export type Forms = { other: string } & Partial<
  Record<Intl.LDMLPluralRule, string>
>;
export type Catalog = Readonly<Record<string, string | Forms>>;
export type Values = Readonly<Record<string, string | number>>;

/** Separates a context from its text in a catalog key: "position|Close". */
export const contextKey = (text: string, context?: string) =>
  context ? `${context}|${text}` : text;
/** A plural's key names both English forms, so a change to either one counts. */
export const pluralKey = (one: string, other: string) => `${one} || ${other}`;

/** The `{name}` placeholders of a text, sorted. */
export const placeholders = (text: string) =>
  [
    ...new Set([...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1])),
  ].sort();

export const fill = (text: string, values: Values = {}) =>
  text.replace(/\{(\w+)\}/g, (whole, name: string) =>
    Object.hasOwn(values, name) ? String(values[name]) : whole,
  );

let locale: Locale = "en";
let catalog: Catalog = {};
const listeners = new Set<() => void>();

export const currentLocale = () => locale;
/** For dates and times: English keeps the browser's own format. */
export const dateLocale = () => (locale === "en" ? undefined : locale);
/** Shows `next` from now on. Its catalog must be loaded already; English needs none. */
export function activate(next: Locale, messages: Catalog = {}) {
  locale = next;
  catalog = messages;
  patterns = undefined;
  counts = undefined;
  said.clear();
  for (const listener of [...listeners]) listener();
}
export function onLocale(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

const entry = (key: string) =>
  Object.hasOwn(catalog, key) ? catalog[key] : undefined;

/** The text in the current language, or the English text itself. */
export function t(text: string, values?: Values, context?: string): string {
  const found = entry(contextKey(text, context));
  // A translation that loses or adds a value is never shown: an amount could go missing.
  const usable =
    typeof found === "string" &&
    found &&
    placeholders(found).join() === placeholders(text).join();
  return fill(usable ? found : text, values);
}

/** `plural(3, "# note", "# notes")`. `values` fills any other placeholder. */
export function plural(
  count: number,
  one: string,
  other: string,
  values?: Values,
): string {
  const found = entry(pluralKey(one, other));
  const wanted = placeholders(one + other).join();
  const usable =
    found &&
    typeof found === "object" &&
    found.other &&
    Object.values(found).every((form) => placeholders(form).join() === wanted);
  const forms: Forms = usable ? found : { one, other };
  const language = forms === found ? locale : "en";
  const form =
    forms[new Intl.PluralRules(language).select(count)] ?? forms.other;
  // Grouped as amounts are in every language, so a number never reads two ways.
  return fill(form.replaceAll("#", count.toLocaleString("en-US")), values);
}

/**
 * Marks English that stays English inside the code (an error, a progress line, a status that other
 * code compares or saves) and is translated only where `say()` shows it. Returns the English. A
 * second text is the context `say()` shows it in, as for `t()`.
 */
export function en(
  text: string | TemplateStringsArray,
  ...values: unknown[]
): string {
  return typeof text === "string"
    ? text
    : text.reduce((all, part, index) => all + String(values[index - 1]) + part);
}

/** "3 deposits", as the SDK counts inside a sentence. */
let counts: Map<string, [string, string]> | undefined;
function counted(text: string): string | undefined {
  counts ??= new Map(
    Object.keys(catalog)
      .filter((key) => /^# .* \|\| # /.test(key))
      .flatMap((key) => {
        const [one, other] = key.split(" || ");
        return [one, other].map((form): [string, [string, string]] => [
          form.slice(2),
          [one, other],
        ]);
      }),
  );
  const [, count, what] = /^(\d+) (.+)$/.exec(text) ?? [];
  const forms = what && counts.get(what);
  return forms ? plural(Number(count), forms[0], forms[1]) : undefined;
}

/** Texts with values, as `en` and errors build them: "Wrong network: {0}". Longest first. */
let patterns: { match: RegExp; text: string }[] | undefined;
const said = new Map<string, string>();
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function compile() {
  return (
    Object.entries(catalog)
      .filter(
        ([key, value]) => typeof value === "string" && key.includes("{0}"),
      )
      .map(([key, value]) => ({
        key,
        value: value as string,
        own: key.replace(/\{\d+\}/g, ""),
      }))
      // Too little text of its own could match an unrelated sentence.
      .filter(({ own }) => (own.match(/\p{L}/gu)?.length ?? 0) >= 6)
      .sort((a, b) => b.own.length - a.own.length)
      .map(({ key, value }) => ({
        match: new RegExp(
          `^${key
            .split(/\{\d+\}/)
            .map(escape)
            .join("([\\s\\S]+?)")}$`,
        ),
        text: value,
      }))
  );
}

/**
 * English made elsewhere, in the current language. Values inside it are kept exactly as they are,
 * unless one is itself a translated text. Anything unknown (a wallet's or RPC's words) is
 * returned unchanged. In a context, its text for that context comes first.
 */
export function say(english: string, context?: string): string {
  if (locale === "en" || !english) return english;
  if (context && typeof entry(contextKey(english, context)) === "string")
    return t(english, undefined, context);
  if (typeof entry(english) === "string") return t(english);
  const known = said.get(english);
  if (known !== undefined) return known;
  let result = english;
  for (const { match, text } of (patterns ??= compile())) {
    const values = match.exec(english)?.slice(1);
    if (!values) continue;
    const numbers = values.map((_, index) => String(index)).sort();
    if (placeholders(text).join() !== numbers.join()) continue;
    result = fill(
      text,
      Object.fromEntries(
        values.map((value, index) => [index, counted(value) ?? t(value)]),
      ),
    );
    break;
  }
  if (said.size > 500) said.clear();
  said.set(english, result);
  return result;
}

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { localize, messages } from "../../landing/localize";
import { page, pagePath } from "../../landing/pages";
import { LOCALES } from "../../shared/i18n/core";

const home = readFileSync(
  new URL("../../landing/index.html", import.meta.url),
  "utf8",
);

describe("landing page languages", () => {
  it("leaves the English page exactly as written", () => {
    expect(localize(home, {})).toBe(home);
    expect(messages(home).length).toBeGreaterThan(200);
  });

  it("translates a sentence with its elements in their new order", () => {
    const html = '<p>Read <a href="/docs">the docs</a> &amp; go.</p>';
    expect(
      localize(html, { "Read <0>the docs</0> & go.": "<0>Docs</0> читайте." }),
    ).toBe('<p><a href="/docs">Docs</a> читайте.</p>');
    // A translation that loses the link is not used.
    expect(localize(html, { "Read <0>the docs</0> & go.": "Читайте." })).toBe(
      html,
    );
  });

  it("escapes translated text and keeps opted-out elements in English", () => {
    expect(localize("<p>Hello</p>", { Hello: "<b>&" })).toBe(
      "<p>&lt;b&gt;&amp;</p>",
    );
    const quote = '<p translate="no">Hello</p>';
    expect(localize(quote, { Hello: "Привет" })).toBe(quote);
  });

  it("gives every language its own address and links to the others", () => {
    for (const { locale } of LOCALES) {
      const html = page(home, locale);
      const url = `https://sealpool.app${pagePath(locale)}`;
      expect(html).toContain(`<html lang="${locale}">`);
      expect(html).toContain(`<link rel="canonical" href="${url}" />`);
      for (const other of LOCALES)
        expect(html).toContain(
          `hreflang="${other.locale}" href="https://sealpool.app${pagePath(other.locale)}"`,
        );
      expect(html).toContain('hreflang="x-default"');
    }
  });
});

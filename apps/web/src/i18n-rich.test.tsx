import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it } from "vitest";
import { activate } from "../../shared/i18n/core";
import { Rich } from "../../shared/i18n/Rich";

afterEach(() => activate("en"));
const draw = (value = "Base") =>
  renderToStaticMarkup(
    <Rich
      text="Read the <a>guide</a> for {chain}."
      values={{ chain: value }}
      tags={{ a: (text) => <a href="/g">{text}</a> }}
    />,
  );

it("renders elements inside a translated sentence", () => {
  expect(draw()).toBe('Read the <a href="/g">guide</a> for Base.');
  activate("ru", {
    "Read the <a>guide</a> for {chain}.": "Для {chain} есть <a>гайд</a>.",
  });
  expect(draw()).toBe('Для Base есть <a href="/g">гайд</a>.');
});
it("shows English when a translation drops the element", () => {
  activate("ru", { "Read the <a>guide</a> for {chain}.": "Гайд для {chain}." });
  expect(draw()).toBe('Read the <a href="/g">guide</a> for Base.');
});
it("never treats a value as an element", () => {
  expect(draw("<a>x</a>")).toBe(
    'Read the <a href="/g">guide</a> for &lt;a&gt;x&lt;/a&gt;.',
  );
});

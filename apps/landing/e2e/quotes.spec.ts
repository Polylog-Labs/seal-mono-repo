import { expect, test, type Locator, type Page } from "@playwright/test";

const QUOTES = [
  ["“Your net worth should not be a public API.”", "Maxime Desalle"],
  [
    "“…what you do with the cash in your pocket and who you buy from or give money to is your business…”",
    "Zooko Wilcox",
  ],
  [
    "“It's about the ability to make a mistake without having it follow you for the rest of your life.”",
    "Edward Snowden",
  ],
  [
    "“Computerization is robbing individuals of the ability to monitor and control the ways information about them is used.”",
    "David Chaum",
  ],
  [
    "“…the right to maintain direct and exclusive control over our own assets is fundamental to the future of our liberty, privacy, and autonomy.”",
    "Peter Van Valkenburgh",
  ],
  [
    "“Cryptography rearranges power: it configures who can do what, from what.”",
    "Phillip Rogaway",
  ],
  ["“Visibility is a trap.”", "Michel Foucault"],
  [
    "“Over himself, over his own body and mind, the individual is sovereign.”",
    "John Stuart Mill",
  ],
  [
    "“Those who would give up essential Liberty, to purchase a little temporary Safety, deserve neither Liberty nor Safety.”",
    "Benjamin Franklin",
  ],
] as const;
const TEXT = new Map<string, string>(
  QUOTES.map(([text, name]) => [name, text]),
);
const NAMES = QUOTES.map(([, name]) => name);

/** The names in the order the page shows them; each visit shuffles it. */
const shownNames = (page: Page) =>
  quotesSection(page).locator("figcaption").allTextContents();

const quotesSection = (page: Page) =>
  page.getByRole("region", { name: "On privacy", exact: true });

/** main.ts has run: it shows the theme toggle. */
const started = (page: Page) =>
  expect(page.locator(".theme-toggle")).toBeVisible();

async function boxes(page: Page) {
  return quotesSection(page)
    .locator("figure")
    .evaluateAll((figures) =>
      figures.map((figure) => {
        const box = figure.getBoundingClientRect();
        const grid = figure.parentElement!.getBoundingClientRect();
        return {
          left: box.left - grid.left,
          right: grid.right - box.right,
          top: Math.round(box.top + scrollY),
          width: box.width,
        };
      }),
    );
}

test("the quotes follow the principles: nine cards, names only, each decrypting once in view", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await started(page);
  const section = quotesSection(page);
  // Directly after the principles, before the closing call to action.
  expect(
    await page.evaluate(() => {
      const quotes = document.querySelector("#quotes")!;
      const closing = document.querySelector(".closing-section")!;
      return {
        after: quotes.previousElementSibling?.id,
        beforeClosing: Boolean(
          quotes.compareDocumentPosition(closing) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        ),
      };
    }),
  ).toEqual({ after: "principles", beforeClosing: true });
  await expect(section.getByRole("heading", { level: 2 })).toHaveText(
    "On privacy",
  );
  const figures = section.locator("figure");
  await expect(figures).toHaveCount(QUOTES.length);
  // Quotes, not testimonials: no portraits, ratings, links or roles.
  await expect(section.locator("img, svg, picture, a")).toHaveCount(0);
  await expect(section).not.toContainText(/trusted by|★/i);
  await expect(section.locator(".quotes-note")).toHaveText(
    "Quotes from public writing, talks, court opinions and founding texts. Their authors are not affiliated with SEAL.",
  );
  // Under the cards, the law: each row an excerpt, its author and where it is from, no links.
  const law = section.getByRole("table", { name: "In the law" });
  await expect(law.getByRole("columnheader")).toHaveText([
    "Excerpt",
    "Author",
    "From",
  ]);
  await expect(law.locator("tbody tr")).toHaveCount(6);
  await expect(law).toContainText("virtual current biography");
  await expect(law).toContainText("Fourth Amendment (1791)");

  // Every quote once, in this visit's order.
  const order = await shownNames(page);
  expect([...order].sort()).toEqual([...NAMES].sort());
  // Not yet seen: each quote is scrambled for the eye, plain for screen readers.
  for (const [i, name] of order.entries()) {
    const text = TEXT.get(name)!;
    const figure = figures.nth(i);
    await expect(figure.locator(":scope > *")).toHaveCount(2);
    await expect(figure.locator(":scope > blockquote > p")).toHaveCount(1);
    await expect(figure.locator(":scope > figcaption")).toHaveText(name);
    const quote = figure.locator("blockquote");
    await expect(quote.locator(".cipher")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
    await expect(quote.locator(".visually-hidden")).toHaveText(text);
    await expect(
      quote.locator(".cipher-glyph.is-cipher").first(),
    ).toBeVisible();
  }

  // Nine equal cards, three to a row.
  const desktop = await boxes(page);
  for (const box of desktop)
    expect(Math.abs(box.width - desktop[0].width)).toBeLessThan(1);
  for (const row of [0, 3, 6]) {
    expect(
      new Set(desktop.slice(row, row + 3).map((box) => box.top)).size,
    ).toBe(1);
    if (row) expect(desktop[row].top).toBeGreaterThan(desktop[row - 3].top);
  }
  // Two to a row on a tablet, the last one centred under the pairs.
  await page.setViewportSize({ width: 820, height: 1100 });
  const tablet = await boxes(page);
  expect(tablet[0].top).toBe(tablet[1].top);
  expect(tablet[8].top).toBeGreaterThan(tablet[7].top);
  expect(Math.abs(tablet[8].left - tablet[8].right)).toBeLessThan(1);
  await page.setViewportSize({ width: 1440, height: 900 });

  // In view, each decrypts into its text and the quote's own HTML returns.
  for (const [i, name] of order.entries()) {
    const quote = figures.nth(i).locator("blockquote");
    await quote.scrollIntoViewIfNeeded();
    await expect(quote).toHaveText(TEXT.get(name)!);
    await expect(quote.locator(".cipher")).toHaveCount(0);
  }
  // Once in view only: back in view, nothing scrambles again.
  await page.locator("#principles").scrollIntoViewIfNeeded();
  await section.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  await expect(section.locator(".cipher")).toHaveCount(0);
  // A mouse on a card does, and the same wave decrypts it into its text.
  const first = figures.first();
  await first.hover();
  await expect(first.locator(".cipher")).toHaveCount(1);
  await page.mouse.move(0, 0);
  await expect(first.locator("blockquote")).toHaveText(TEXT.get(order[0])!);
  await expect(section.locator(".cipher")).toHaveCount(0);

  // One column on a phone.
  await page.setViewportSize({ width: 390, height: 844 });
  const phone = await boxes(page);
  for (const [i, box] of phone.entries()) {
    expect(box.left).toBeLessThan(1);
    expect(box.right).toBeLessThan(1);
    if (i) expect(box.top).toBeGreaterThan(phone[i - 1].top);
  }
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});

/** One frame of a card during a wave. */
type Frame = { box: string; grid: number; stage: boolean; scrambled: number };

/** A card's quote: its paragraph's HTML, and what the eye and a screen reader get. */
const quoteState = (figure: Locator) =>
  figure.locator(".quote-text").evaluate((text) => ({
    html: text.innerHTML,
    stage: text.querySelector(".cipher")?.getAttribute("aria-hidden"),
    label: text.querySelector(".visually-hidden")?.textContent,
  }));

test("a mouse on a card decrypts its quote again, one wave at a time, the card keeping its size", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await started(page);
  const section = quotesSection(page);
  const figures = section.locator("figure");
  const order = await shownNames(page);

  // Not yet seen: a pointer on the card leaves the quote to its first decrypt.
  const unseen = figures.last();
  await unseen
    .locator(".cipher")
    .evaluate((stage) => stage.setAttribute("data-first", ""));
  await unseen.dispatchEvent("pointerenter", { pointerType: "mouse" });
  await expect(unseen.locator(".cipher[data-first]")).toHaveCount(1);

  // The longest quote, its wave the longest, read in view first.
  const name = "Peter Van Valkenburgh";
  const text = TEXT.get(name)!;
  const figure = figures.nth(order.indexOf(name));
  const quote = figure.locator("blockquote");
  await quote.scrollIntoViewIfNeeded();
  await expect(quote).toHaveText(text);
  await expect(quote.locator(".cipher")).toHaveCount(0);
  const plain = await quoteState(figure);

  // A touch is no hover: nothing scrambles.
  await figure.dispatchEvent("pointerenter", { pointerType: "touch" });
  await page.waitForTimeout(100);
  await expect(quote.locator(".cipher")).toHaveCount(0);

  // Every frame from here: the card's box, the grid's, and how many letters are scrambled.
  await figure.evaluate((card) => {
    const grid = card.parentElement!;
    const frames: Frame[] = [];
    const sample = () => {
      const box = card.getBoundingClientRect();
      frames.push({
        box: [box.left, box.top + scrollY, box.width, box.height].join(),
        grid: grid.getBoundingClientRect().height,
        stage: Boolean(card.querySelector(".cipher")),
        scrambled: card.querySelectorAll(".cipher-glyph.is-cipher").length,
      });
      if (!("stopFrames" in window)) requestAnimationFrame(sample);
    };
    Object.assign(window, { frames });
    requestAnimationFrame(sample);
  });

  await figure.hover();
  await expect(quote.locator(".cipher")).toHaveCount(1);
  // The eye gets noise; a screen reader still hears the quote alone.
  const scrambled = await quoteState(figure);
  expect(scrambled.stage).toBe("true");
  expect(scrambled.label).toBe(text);
  // Away, and back once a quarter of the letters read: the wave runs on and nothing restarts.
  await page.mouse.move(0, 0);
  const letters = quote.locator(".cipher-glyph");
  const scrambling = quote.locator(".cipher-glyph.is-cipher");
  const total = await letters.count();
  await expect
    .poll(() => scrambling.count(), { intervals: [20] })
    .toBeLessThan(total * 0.75);
  await figure.hover();
  expect(await quote.locator(".cipher").count()).toBe(1);
  expect(await scrambling.count()).toBeLessThan(total * 0.75);
  // Leaving mid-wave lets it finish: the quote's own HTML returns, exactly.
  await page.mouse.move(0, 0);
  await expect(quote).toHaveText(text);
  await expect(quote.locator(".cipher")).toHaveCount(0);
  expect(await quoteState(figure)).toEqual(plain);
  await page.waitForTimeout(100);

  const frames = await page.evaluate(() => {
    Object.assign(window, { stopFrames: true });
    return (window as unknown as { frames: Frame[] }).frames;
  });
  // One wave: scrambled from the start, never scrambling a letter again until it reads plainly.
  const wave = frames.filter((frame) => frame.stage);
  const start = frames.findIndex((frame) => frame.stage);
  expect(wave.length).toBeGreaterThan(5);
  expect(frames.slice(start, start + wave.length)).toEqual(wave);
  expect(wave[0].scrambled).toBeGreaterThan(text.length / 2);
  for (const [i, frame] of wave.entries())
    if (i) expect(frame.scrambled).toBeLessThanOrEqual(wave[i - 1].scrambled);
  // The card and the grid keep their size and place through the wave.
  expect(new Set(frames.map((frame) => frame.box)).size).toBe(1);
  expect(new Set(frames.map((frame) => frame.grid)).size).toBe(1);

  // Once plain, the next hover decrypts it again.
  await figure.hover();
  await expect(quote.locator(".cipher")).toHaveCount(1);
  await page.mouse.move(0, 0);
  await expect(quote).toHaveText(text);
  expect(await quoteState(figure)).toEqual(plain);
});

test("hovering a legal row animates all three cells and preserves the original citation", async ({
  page,
}) => {
  await page.goto("/");
  await started(page);
  const row = page.locator(".law-table tbody tr").first();
  await row.scrollIntoViewIfNeeded();
  const original = await row.innerHTML();
  const height = await row.evaluate(
    (row) => row.getBoundingClientRect().height,
  );
  await row.dispatchEvent("pointerenter", { pointerType: "touch" });
  await expect(row.locator(".cipher")).toHaveCount(0);
  await row.locator(".law-author").hover();
  await expect(row.locator('td .cipher[aria-hidden="true"]')).toHaveCount(3);
  expect(await row.evaluate((row) => row.getBoundingClientRect().height)).toBe(
    height,
  );
  await expect(row.locator(".cipher")).toHaveCount(0);
  expect(await row.innerHTML()).toBe(original);
});

test("with reduced motion the quotes show their text at once", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await started(page);
  const section = quotesSection(page);
  const figures = section.locator("figure");
  // Before and after scrolling in: the final text, never a cipher.
  for (const [i, name] of (await shownNames(page)).entries())
    await expect(figures.nth(i).locator("blockquote")).toHaveText(
      TEXT.get(name)!,
    );
  await expect(section.locator(".cipher")).toHaveCount(0);
  await section.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  await expect(section.locator(".cipher")).toHaveCount(0);
  // Nor does a mouse on a card scramble it.
  await figures.first().hover();
  await section.locator(".law-source").first().hover();
  await page.waitForTimeout(300);
  await expect(section.locator(".cipher")).toHaveCount(0);
});

test("choosing reduced motion with the page open shows every quote's text", async ({
  page,
}) => {
  await page.goto("/");
  await started(page);
  const section = quotesSection(page);
  await expect(section.locator(".cipher")).toHaveCount(QUOTES.length);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(section.locator(".cipher")).toHaveCount(0);
  for (const [i, name] of (await shownNames(page)).entries())
    await expect(section.locator("blockquote").nth(i)).toHaveText(
      TEXT.get(name)!,
    );
  // A mouse on a card, read or not, scrambles nothing from then on.
  await section.locator("figure").first().hover();
  await page.waitForTimeout(300);
  await expect(section.locator(".cipher")).toHaveCount(0);
});

test("each visit shows the quotes in a new order", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const orders = new Set<string>();
  for (let visit = 0; visit < 6; visit++) {
    await page.goto("/");
    await started(page);
    const order = await shownNames(page);
    expect([...order].sort()).toEqual([...NAMES].sort());
    orders.add(order.join("|"));
  }
  // Six visits all in one order: fewer than once in 10^27 tries.
  expect(orders.size).toBeGreaterThan(1);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { marked } from "marked";
import { renderPage, searchIndex } from "./prerender.ts";
import { tabs, pages, pagePath, pageForPath, queryPagePath } from "./pages.ts";

const template = await readFile(
  new URL("./index.html", import.meta.url),
  "utf8",
);
const rendered = new Map();
for (const page of pages)
  rendered.set(page.id, await renderPage(template, page));
// The sidebar's own pages, without the tab switcher it shows on phones.
const sidebarOf = (id) =>
  rendered
    .get(id)
    .match(/<nav id="navigation"[\s\S]*?<\/nav>/)[0]
    .replace(/<div class="sidebar-tabs">[\s\S]*?<\/div>/, "");

test("three tabs each own a sidebar, and every page appears in exactly one", () => {
  assert.deepEqual(
    tabs.map((tab) => tab.title),
    ["Use SEAL", "Build", "Operate"],
  );
  assert.equal(new Set(pages.map((page) => page.id)).size, pages.length);
  assert.equal(new Set(pages.map((page) => page.path)).size, pages.length);
  assert.equal(pages[0].id, "README");
  assert.equal(pagePath("README"), "/");
  for (const page of pages) {
    const sidebar = sidebarOf(page.id);
    assert.match(sidebar, new RegExp(`data-tab="${page.tab}"`), page.id);
    for (const other of pages) {
      const listed = sidebar.includes(`<a href="${other.path}"`);
      assert.equal(listed, other.tab === page.tab, `${other.id} on ${page.id}`);
    }
    assert.equal(
      sidebar.match(/aria-current="page"/g)?.length,
      1,
      `${page.id} marks itself once`,
    );
  }
});

test("the reader's pages start with what SEAL is, and the operator documents stay in Operate", () => {
  const use = pages.filter((page) => page.tab === "use").map((page) => page.id);
  assert.deepEqual(use.slice(0, 2), ["README", "PRINCIPLES"]);
  for (const id of ["GETTING_STARTED", "HOW_IT_WORKS", "COMPARE", "LEGAL"])
    assert.ok(use.includes(id), id);
  for (const id of ["SIMPLE_RELAYER", "SEPOLIA_SANDBOX", "MAINNET_RELEASE"])
    assert.equal(pages.find((page) => page.id === id).tab, "operate", id);
  assert.equal(pageForPath("/protocol/multisigs/"), undefined);
  const overview = rendered.get("README");
  assert.match(overview, /<a href="\/" data-tab="use" aria-current="true">/);
  assert.doesNotMatch(
    overview.match(/<nav class="doc-pager"[\s\S]*?<\/nav>/)[0],
    /href="\/protocol\//,
  );
  assert.match(overview, /class="callout callout-note"/);
  for (const [id, html] of rendered)
    assert.doesNotMatch(
      html,
      /<blockquote>\s*<p>\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/,
      id,
    );
  assert.match(overview, /Zcash/);
});

test("a child page opens its parent in the sidebar and in the breadcrumbs", () => {
  const specification = rendered.get("SPEC");
  assert.match(specification, /data-tab="build" aria-current="true"/);
  assert.match(
    specification,
    /Architecture<\/a><button class="nav-toggle" type="button" aria-expanded="true"/,
  );
});

test("search covers every page and its sections, with anchors that exist", async () => {
  const entries = await searchIndex();
  for (const page of pages)
    assert.ok(
      entries.some((entry) => entry.path === page.path && !entry.section),
      page.id,
    );
  for (const entry of entries.filter((entry) => entry.anchor))
    assert.ok(
      rendered.get(pageForPath(entry.path).id).includes(`id="${entry.anchor}"`),
      `${entry.path}#${entry.anchor}`,
    );
  assert.ok(entries.length > pages.length * 4);
});

test("every page has readable HTML, unique metadata and valid routes and fragments", () => {
  const descriptions = new Set();
  for (const page of pages) {
    const html = rendered.get(page.id);
    assert.match(html, /<h1 /);
    assert.ok(!html.includes("Loading documentation"));
    assert.ok(html.includes(`https://docs.sealpool.app${pagePath(page.id)}`));
    descriptions.add(html.match(/name="description" content="([^"]+)"/)[1]);
    for (const [, href] of html.matchAll(/<a[^>]*href="([^"]+)"/g)) {
      if (!href.startsWith("/") && !href.startsWith("#")) continue;
      const url = new URL(
        href.replaceAll("&amp;", "&"),
        "https://docs.sealpool.app" + page.path,
      );
      const target = pageForPath(url.pathname);
      if (target) {
        if (url.hash) {
          const id = decodeURIComponent(url.hash.slice(1));
          assert.ok(
            rendered.get(target.id).includes(`id="${id}"`),
            `Missing anchor ${href} on ${page.id}`,
          );
        }
      } else {
        assert.ok(
          existsSync(new URL("./public" + url.pathname, import.meta.url)),
          `Missing internal link ${href} on ${page.id}`,
        );
      }
    }
    assert.doesNotMatch(
      html,
      /href="(?!https:)[^"]*\.md(?:#[^"]*)?"/,
      `Markdown source link on ${page.id}`,
    );
  }
  assert.equal(descriptions.size, pages.length);
});

test("page IDs in the query resolve to their pages", () => {
  // The web app links to these two.
  assert.equal(queryPagePath("SWAP"), "/swap/");
  assert.equal(queryPagePath("AUDIT"), "/protocol/security-model/");
  assert.equal(queryPagePath("NO_SUCH_PAGE"), undefined);
  assert.ok(
    rendered
      .get("RISKS_SECURITY")
      .includes(`href="${pagePath("SECURITY_MODEL")}"`),
  );
});

test("landing page documentation links resolve, including support and recovery anchors", async () => {
  const landing = await readFile(
    new URL("../apps/landing/index.html", import.meta.url),
    "utf8",
  );
  for (const [, href] of landing.matchAll(
    /href="(https:\/\/docs\.sealpool\.app[^\"]*)"/g,
  )) {
    const url = new URL(href);
    const page = pageForPath(url.pathname);
    assert.ok(page, `Landing links to missing page ${href}`);
    if (url.hash)
      assert.ok(
        rendered.get(page.id).includes(`id="${url.hash.slice(1)}"`),
        href,
      );
  }
  const card = landing.match(/property="og:image"\s+content="([^"]+)"/)[1];
  assert.ok(
    existsSync(
      new URL(
        "../apps/landing/public" + new URL(card).pathname,
        import.meta.url,
      ),
    ),
  );
});

test("local server resolves page queries, serves every page and answers 404 otherwise", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("./", import.meta.url)),
    logLevel: "silent",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  try {
    await server.listen();
    const origin = server.resolvedUrls.local[0];
    for (const page of pages) {
      const current = await fetch(new URL(page.path, origin));
      assert.equal(current.status, 200, page.path);
      assert.ok(
        !(await current.text()).includes("Loading documentation"),
        page.path,
      );
    }
    const query = await fetch(new URL("/?page=SWAP&from=email", origin), {
      redirect: "manual",
    });
    assert.equal(query.status, 308);
    assert.equal(query.headers.get("location"), "/swap/?from=email");
    const missing = await fetch(new URL("/this-guide-does-not-exist/", origin));
    assert.equal(missing.status, 404);
    // "Copy page" and agents read each page's Markdown, with docs links made absolute.
    const markdown = await fetch(new URL("/getting-started/index.md", origin));
    assert.equal(markdown.status, 200);
    const source = await markdown.text();
    assert.match(source, /^# Quickstart/);
    assert.match(
      source,
      /\(https:\/\/docs\.sealpool\.app\/backup-recovery\/\)/,
    );
    const index = await fetch(new URL("/search-index.json", origin));
    assert.ok((await index.json()).length > pages.length);
    const llms = await (await fetch(new URL("/llms.txt", origin))).text();
    for (const page of pages)
      assert.ok(llms.includes(`${page.path}index.md)`), page.id);
  } finally {
    await server.close();
  }
});

test("the docs carry no dates apart from the whitepaper's Markdown copy", async () => {
  const month =
    "(January|February|March|April|May|June|July|August|September|October|November|December)";
  const date = new RegExp(
    `\\b20\\d{2}-\\d{2}-\\d{2}\\b|\\b\\d{1,2} ${month} 20\\d{2}\\b|\\b${month} (\\d{1,2}, )?20\\d{2}\\b`,
  );
  const root = fileURLToPath(new URL(".", import.meta.url));
  const files = (await readdir(root, { recursive: true })).filter(
    (name) =>
      name.endsWith(".md") &&
      name !== "protocol/WHITEPAPER.md" &&
      !name.includes("node_modules") &&
      !name.startsWith("dist/"),
  );
  assert.ok(files.length > 10);
  for (const name of files) {
    // Link targets may contain dates (a blog post's URL); the text may not.
    const text = (await readFile(root + name, "utf8"))
      .replace(/\]\([^)]*\)/g, "]")
      .replace(/https?:\/\/\S+/g, "");
    const match = text.match(date);
    assert.equal(match, null, `${name} mentions a date: ${match?.[0]}`);
  }
});

// Prettier 3.3 (`just format`) joins a `> [!NOTE]` marker to a following line that starts with
// bold or code, which breaks the callout here and on GitHub. A blank quoted line keeps it apart.
test("callouts keep their marker on its own line, followed by a blank quoted line", async () => {
  const root = fileURLToPath(new URL(".", import.meta.url));
  const files = (await readdir(root, { recursive: true })).filter(
    (name) =>
      name.endsWith(".md") &&
      !name.includes("node_modules") &&
      !name.startsWith("dist"),
  );
  for (const name of files) {
    const markdown = await readFile(root + name, "utf8");
    marked.walkTokens(marked.lexer(markdown), (token) => {
      if (token.type !== "blockquote") return;
      const [first, next] = token.raw.split("\n");
      if (!/^\s*>\s*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/.test(first))
        return;
      const line = markdown
        .slice(0, markdown.indexOf(token.raw))
        .split("\n").length;
      const where = `${name}:${line}`;
      assert.match(
        first,
        /^> \[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]$/,
        `${where}: put the callout marker alone on its line`,
      );
      assert.equal(
        next,
        ">",
        `${where}: follow the callout marker with a line holding only ">"`,
      );
    });
  }
  for (const [id, html] of rendered)
    assert.doesNotMatch(
      html,
      /<p class="callout-title">[^<]*<\/p><p>&gt;/,
      `${id} has a callout that starts with a stray ">"`,
    );
});

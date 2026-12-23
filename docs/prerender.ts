import { readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve, posix } from "node:path";
import { Marked } from "marked";
import {
  tabs,
  pages,
  pageById,
  pageBySource,
  pagePath,
  pageForPath,
  queryPagePath,
  tabById,
  tabPath,
  unpublished,
} from "./pages.ts";

const root = fileURLToPath(new URL("./", import.meta.url));
const origin = "https://docs.sealpool.app";
const escape = (value) =>
  String(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
const entities = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };
const decodeEntities = (value) =>
  value.replace(/&(amp|lt|gt|quot|#39);/g, (_, name) => entities[name]);
const slug = (text) =>
  text
    .toLowerCase()
    .replace(/<[^>]+>/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
// Plain text of rendered HTML, with block ends kept as spaces.
const plain = (html) =>
  decodeEntities(
    html
      .replace(/<\/(?:p|h[1-6]|li|th|td|pre|blockquote)>|<br\s*\/?>/g, " ")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/\s+/g, " ")
    .trim();

const icon = {
  chevron:
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5" /></svg>',
  home: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 7.2 8 2.5l5.5 4.7V13a.5.5 0 0 1-.5.5H9.6V10H6.4v3.5H3a.5.5 0 0 1-.5-.5Z" /></svg>',
};
const callouts = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
};

// A relative Markdown link resolves to the docs page built from its target, to a public file,
// or, for a repository file that is not a page, to its repository path.
function resolveLink(page, href) {
  if (/^(?:[a-z][a-z\d+.-]*:|#|\/)/i.test(href)) return { href };
  const [path, fragment = ""] = href.split(/(?=[?#])/);
  const source = posix.normalize(posix.join(posix.dirname(page.source), path));
  const target = pageBySource.get(source);
  if (target) return { href: pagePath(target.id) + fragment };
  if (source.startsWith("public/") && !source.startsWith("public/spec/"))
    return { href: "/" + source.slice(7) + fragment };
  if (
    source.endsWith(".md") &&
    !source.startsWith("../") &&
    !unpublished.has(source)
  )
    throw new Error(
      `Unregistered documentation link ${source} in ${page.source}`,
    );
  return { repositoryPath: posix.normalize(posix.join("docs", source)) };
}

export async function renderMarkdown(page) {
  const headings = [];
  const markdown = await readFile(resolve(root, page.source), "utf8");
  const definitions = new Map();
  const source = markdown.replace(
    /^\[\^([a-z-]+)\]: (.+)$/gm,
    (_, name, text) => {
      definitions.set(name, text);
      return "";
    },
  );
  const footnotes = new Map();
  const marked = new Marked({
    gfm: true,
    renderer: {
      heading({ tokens, depth }) {
        const text = this.parser.parseInline(tokens),
          id = slug(text);
        if (depth === 2 || depth === 3) headings.push({ text, id, depth });
        return `<h${depth} id="${id}"><a class="heading-anchor" href="#${id}">${text}</a></h${depth}>`;
      },
      // GitHub's alert syntax, `> [!NOTE]`, renders as a callout.
      blockquote({ tokens }) {
        const inner = this.parser.parse(tokens);
        const alert = inner.match(
          /^<p>\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/,
        );
        if (!alert) return `<blockquote>\n${inner}</blockquote>\n`;
        const kind = alert[1].toLowerCase();
        const rest = `<p>${inner.slice(alert[0].length)}`.replace(
          /^<p><\/p>\s*/,
          "",
        );
        return `<div class="callout callout-${kind}" role="note"><p class="callout-title">${callouts[kind]}</p>${rest}</div>\n`;
      },
      link({ href, title, tokens }) {
        const text = this.parser.parseInline(tokens);
        const target = resolveLink(page, href);
        if (page.id === "AGENT_CLI" && target.href === "/agents.json")
          return `<span class="agent-guide"><a href="${target.href}">${text}</a><button type="button" class="copy-agent-link" data-link="${origin}${target.href}" aria-live="polite" hidden>Copy agent link</button></span>`;
        if (target.repositoryPath)
          // Source files are not docs pages: show their repository path instead of a link.
          return `<span class="repository-reference">${text} <code>${escape(target.repositoryPath)}</code></span>`;
        // A PDF opens in its own window, so the docs stay open behind it.
        const pdf = /\.pdf(?:[?#]|$)/i.test(target.href)
          ? ' target="_blank" rel="noopener"'
          : "";
        return `<a href="${escape(target.href)}"${title ? ` title="${escape(title)}"` : ""}${pdf}>${text}</a>`;
      },
    },
  });
  marked.use({
    extensions: [
      {
        name: "footnoteReference",
        level: "inline",
        tokenizer(text) {
          const match = /^\[\^([a-z-]+)\]/.exec(text);
          if (match && definitions.has(match[1]))
            return { type: "footnoteReference", raw: match[0], name: match[1] };
        },
        renderer({ name }) {
          if (!footnotes.has(name))
            footnotes.set(name, { number: footnotes.size + 1, references: 0 });
          const note = footnotes.get(name);
          const id = `fnref-${name}-${++note.references}`;
          return `<sup id="${id}"><a href="#fn-${name}" aria-label="Footnote ${note.number}">${note.number}</a></sup>`;
        },
      },
    ],
  });
  let body = marked
    .parse(source)
    .replaceAll("<table>", '<div class="table-wrap"><table>')
    .replaceAll("</table>", "</table></div>");
  if (footnotes.size) {
    const notes = [...footnotes].map(([name, { number, references }]) => {
      const backlinks = Array.from(
        { length: references },
        (_, index) =>
          `<a href="#fnref-${name}-${index + 1}" aria-label="Back to footnote ${number} reference ${index + 1}">↩</a>`,
      ).join(" ");
      return `<li id="fn-${name}">${marked.parseInline(definitions.get(name))} ${backlinks}</li>`;
    });
    body += `<section aria-label="Footnotes"><ol>${notes.join("\n")}</ol></section>`;
  }
  return { markdown, body, headings };
}

// The page's Markdown, with links made absolute, for "Copy page" and for agents.
export async function pageMarkdown(page) {
  const markdown = await readFile(resolve(root, page.source), "utf8");
  return markdown.replace(/\]\(([^)\s]+)\)/g, (whole, href) => {
    const target = resolveLink(page, href);
    if (target.repositoryPath) return whole;
    return `](${target.href.startsWith("/") ? origin + target.href : target.href})`;
  });
}

const tabLinks = (current) =>
  tabs
    .map(
      (tab) =>
        `<a href="${tabPath(tab.id)}" data-tab="${tab.id}"${tab.id === current ? ' aria-current="true"' : ""}>${escape(tab.title)}</a>`,
    )
    .join("");

function sidebar(page) {
  const tab = tabById.get(page.tab);
  const link = (entry) =>
    `<a href="${entry.path}"${entry.id === page.id ? ' aria-current="page"' : ""}>${escape(entry.label)}</a>`;
  const groups = tab.groups
    .map(({ title, pages: entries }) => {
      const items = entries
        .map((entry) => {
          if (!entry.children.length) return `<li>${link(entry)}</li>`;
          const open =
            entry.id === page.id || page.parent === entry.id ? "true" : "false";
          return `<li class="nav-branch"><div class="nav-row">${link(entry)}<button class="nav-toggle" type="button" aria-expanded="${open}" aria-label="${escape(entry.label)}: more pages">${icon.chevron}</button></div><ul class="nav-children"${open === "true" ? "" : " hidden"}>${entry.children.map((child) => `<li>${link(child)}</li>`).join("")}</ul></li>`;
        })
        .join("");
      return `<section class="nav-group"><h2>${escape(title)}</h2><ul>${items}</ul></section>`;
    })
    .join("");
  return `<nav id="navigation" data-tab="${tab.id}"><div class="sidebar-tabs">${tabLinks(tab.id)}</div>${groups}</nav>`;
}

function breadcrumbs(page) {
  const parent = page.parent && pageById.get(page.parent);
  const crumbs = [
    `<a class="crumb-home" href="/" aria-label="Documentation home">${icon.home}</a>`,
    `<a href="${tabPath(page.tab)}">${escape(tabById.get(page.tab).title)}</a>`,
    `<span>${escape(page.group)}</span>`,
    ...(parent ? [`<a href="${parent.path}">${escape(parent.label)}</a>`] : []),
    `<span aria-current="page">${escape(page.label)}</span>`,
  ];
  return `<nav class="breadcrumbs" aria-label="Breadcrumb">${crumbs.join('<span class="crumb-separator" aria-hidden="true">/</span>')}</nav>`;
}

function pager(page) {
  const sequence = pages.filter((p) => p.tab === page.tab);
  const index = sequence.findIndex((p) => p.id === page.id);
  return [sequence[index - 1], sequence[index + 1]]
    .map((target, i) =>
      target
        ? `<a class="pager-link ${i ? "next" : "previous"}" href="${target.path}"><span>${i ? "Next" : "Previous"}</span><strong>${escape(target.label)}</strong></a>`
        : "<span></span>",
    )
    .join("");
}

export async function renderPage(template, page) {
  const { body, headings } = await renderMarkdown(page);
  // The summary starts after the page's own heading, as plain text cut at a word.
  const text = plain(body.replace(/<h1[\s\S]*?<\/h1>/, " "));
  const summary =
    text.length > 155 ? `${text.slice(0, text.lastIndexOf(" ", 155))}…` : text;
  const description = `${page.label}: ${summary}`;
  const canonical = origin + page.path;
  const outline = headings.length
    ? `<h2>On this page</h2><ul>${headings.map((h) => `<li class="depth-${h.depth}"><a href="#${h.id}">${h.text}</a></li>`).join("")}</ul>`
    : "";
  return template
    .replace(
      /<title>.*?<\/title>/,
      `<title>${escape(page.label)} · SEAL documentation</title>`,
    )
    .replace(
      /<meta\s+name="description"[\s\S]*?\/>/,
      `<meta name="description" content="${escape(description)}" /><link rel="canonical" href="${canonical}" /><meta property="og:title" content="${escape(page.label)} · SEAL" /><meta property="og:description" content="${escape(description)}" /><meta property="og:url" content="${canonical}" /><meta property="og:type" content="article" />`,
    )
    .replace(
      /(<nav class="tabs" id="tabs"[^>]*>)<\/nav>/,
      `$1${tabLinks(page.tab)}</nav>`,
    )
    .replace('<nav id="navigation"></nav>', sidebar(page))
    .replace(
      /(<main id="content"[^>]*>)[\s\S]*?<\/main>/,
      (_, opening) =>
        `${opening}<div class="page-header">${breadcrumbs(page)}<button class="copy-page" type="button" data-markdown="${page.path}index.md">Copy page</button></div><article class="prose">${body}</article><nav class="doc-pager" aria-label="Documentation pages">${pager(page)}</nav></main>`,
    )
    .replace(
      /(<aside\s+id="page-outline"[^>]*>)[\s\S]*?<\/aside>/,
      `$1${outline}</aside>`,
    );
}

// One search entry per page and per section, with the section's opening text.
export async function searchIndex() {
  const entries = [];
  for (const page of pages) {
    const { body } = await renderMarkdown(page);
    const [intro, ...sections] = body.split(/(?=<h[23] id=")/);
    const tab = tabById.get(page.tab).title;
    entries.push({
      page: page.label,
      tab,
      path: page.path,
      text: plain(intro.replace(/<h1[\s\S]*?<\/h1>/, " ")).slice(0, 400),
    });
    for (const section of sections) {
      const heading = section.match(/^<h([23]) id="([^"]+)">([\s\S]*?)<\/h\1>/);
      if (!heading) continue;
      entries.push({
        page: page.label,
        tab,
        path: page.path,
        section: plain(heading[3]),
        anchor: heading[2],
        text: plain(section.slice(heading[0].length)).slice(0, 400),
      });
    }
  }
  return entries;
}

// An index of every page for agents, in the llms.txt format.
function llmsText() {
  const lines = [
    "# SEAL documentation",
    "",
    "> SEAL is a private onchain account on Ethereum: a shielded pool for holding, earning, sending and trading assets without publishing your balance or history. Each page is also available as Markdown at its path followed by index.md.",
    "",
    `- [SEAL CLI guide for agents (JSON)](${origin}/agents.json)`,
  ];
  for (const tab of tabs) {
    lines.push("", `## ${tab.title}`, "");
    for (const page of pages.filter((p) => p.tab === tab.id))
      lines.push(`- [${page.label}](${origin}${page.path}index.md)`);
  }
  return lines.join("\n") + "\n";
}

const notFound =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>Page not found · SEAL</title></head><body><h1>Page not found</h1><p><a href="/">Go to the SEAL documentation</a></p></body></html>';

export function prerenderDocs() {
  let outDir;
  let building = false;
  return {
    name: "seal-static-docs",
    enforce: "post",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
      building = config.command === "build";
    },
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        const url = new URL(request.url, "http://localhost");
        const requested = url.searchParams.get("page");
        const redirect = requested && queryPagePath(requested);
        if (redirect) {
          url.searchParams.delete("page");
          response.statusCode = 308;
          response.setHeader("Location", redirect + url.search);
          return response.end();
        }
        try {
          if (url.pathname === "/search-index.json") {
            response.setHeader("Content-Type", "application/json");
            return response.end(JSON.stringify(await searchIndex()));
          }
          if (url.pathname === "/llms.txt") {
            response.setHeader("Content-Type", "text/plain; charset=utf-8");
            return response.end(llmsText());
          }
          const source =
            url.pathname.endsWith("/index.md") &&
            pageForPath(url.pathname.slice(0, -"index.md".length));
          if (source) {
            response.setHeader("Content-Type", "text/markdown; charset=utf-8");
            return response.end(await pageMarkdown(source));
          }
          const page = pageForPath(url.pathname);
          if (!page) {
            if (
              !url.pathname.startsWith("/@") &&
              !posix.extname(url.pathname)
            ) {
              response.statusCode = 404;
              response.setHeader("Content-Type", "text/html; charset=utf-8");
              return response.end(notFound);
            }
            return next();
          }
          const template = await readFile(resolve(root, "index.html"), "utf8");
          const html = await server.transformIndexHtml(
            url.pathname,
            await renderPage(template, page),
          );
          response.setHeader("Content-Type", "text/html");
          response.end(html);
        } catch (error) {
          next(error);
        }
      });
      server.watcher.on("change", (file) => {
        if (file.endsWith(".md")) server.ws.send({ type: "full-reload" });
      });
    },
    async closeBundle() {
      if (!building) return;
      await rm(resolve(outDir, "spec"), { recursive: true, force: true });
      const template = await readFile(resolve(outDir, "index.html"), "utf8");
      for (const page of pages) {
        const directory = resolve(outDir, `.${page.path}`);
        await mkdir(directory, { recursive: true });
        await writeFile(
          resolve(directory, "index.html"),
          await renderPage(template, page),
        );
        await writeFile(
          resolve(directory, "index.md"),
          await pageMarkdown(page),
        );
      }
      await writeFile(
        resolve(outDir, "search-index.json"),
        JSON.stringify(await searchIndex()),
      );
      await writeFile(resolve(outDir, "llms.txt"), llmsText());
      await writeFile(resolve(outDir, "404.html"), notFound);
      await writeFile(
        resolve(outDir, "sitemap.xml"),
        `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${pages.map((p) => `<url><loc>${origin}${p.path}</loc></url>`).join("")}</urlset>`,
      );
      await writeFile(
        resolve(outDir, "robots.txt"),
        `User-agent: *\nAllow: /\nSitemap: ${origin}/sitemap.xml\n`,
      );
    },
  };
}

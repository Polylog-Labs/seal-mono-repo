import { pageForPath, queryPagePath } from "./pages.ts";
import { inject } from "@vercel/analytics";
import { sanitizeAnalyticsEvent } from "../apps/shared/analytics";

if (import.meta.env.PROD)
  inject({ mode: "production", beforeSend: sanitizeAnalyticsEvent });

const requested = new URLSearchParams(location.search).get("page");
const requestedPath = requested && queryPagePath(requested);
if (requestedPath) {
  const query = new URLSearchParams(location.search);
  query.delete("page");
  location.replace(
    requestedPath + (query.size ? `?${query}` : "") + location.hash,
  );
}

const root = document.documentElement;
const sidebar = document.querySelector<HTMLElement>(".sidebar")!;
const menu = document.querySelector<HTMLButtonElement>(".menu-button")!;
const tabs = document.querySelector<HTMLElement>("#tabs")!;
const content = document.querySelector<HTMLElement>("#content")!;
const outline = document.querySelector<HTMLElement>("#page-outline")!;
const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

// Sidebar: keep its scroll position across page loads, open and close the phone menu, and
// fold the pages under a parent.
const scrollKey = "seal-docs-sidebar-scroll";
try {
  sidebar.scrollTop = Number(sessionStorage.getItem(scrollKey) || 0);
} catch {}
sidebar.addEventListener("scroll", () => {
  try {
    sessionStorage.setItem(scrollKey, String(sidebar.scrollTop));
  } catch {}
});
function setMenu(open: boolean) {
  sidebar.classList.toggle("open", open);
  root.classList.toggle("menu-open", open);
  menu.setAttribute("aria-expanded", String(open));
}
menu.addEventListener("click", () =>
  setMenu(!sidebar.classList.contains("open")),
);
function setBranch(toggle: HTMLButtonElement, open: boolean) {
  toggle.setAttribute("aria-expanded", String(open));
  const children = toggle
    .closest(".nav-branch")
    ?.querySelector<HTMLElement>(".nav-children");
  if (children) children.hidden = !open;
}
sidebar.addEventListener("click", (event) => {
  const toggle = (event.target as Element).closest<HTMLButtonElement>(
    ".nav-toggle",
  );
  if (toggle)
    setBranch(toggle, toggle.getAttribute("aria-expanded") !== "true");
});

// Theme: the saved choice, or the system's until the reader picks one.
const themeButton = document.querySelector<HTMLButtonElement>(".theme-button")!;
const labelTheme = () =>
  themeButton.setAttribute(
    "aria-label",
    root.dataset.theme === "light"
      ? "Switch to dark theme"
      : "Switch to light theme",
  );
labelTheme();
themeButton.addEventListener("click", () => {
  root.dataset.theme = root.dataset.theme === "light" ? "dark" : "light";
  try {
    localStorage.setItem("seal-docs-theme", root.dataset.theme);
  } catch {}
  labelTheme();
  void renderDiagrams();
});

// Diagrams render with the current theme and keep their source to render again.
const diagramTheme = () =>
  root.dataset.theme === "light"
    ? {
        darkMode: false,
        background: "transparent",
        primaryColor: "#eaf2fd",
        primaryTextColor: "#10243c",
        primaryBorderColor: "#8db4ea",
        secondaryColor: "#f3f7fc",
        tertiaryColor: "#ffffff",
        lineColor: "#7a91b1",
        textColor: "#2b3f57",
        edgeLabelBackground: "#f6f9fc",
        fontFamily: "DM Sans, sans-serif",
        fontSize: "15px",
      }
    : {
        darkMode: true,
        background: "transparent",
        primaryColor: "#13233a",
        primaryTextColor: "#e6eefa",
        primaryBorderColor: "#3d6aa6",
        secondaryColor: "#0f1c30",
        tertiaryColor: "#0b1525",
        lineColor: "#7090ba",
        textColor: "#c9d6e6",
        edgeLabelBackground: "#0a1425",
        fontFamily: "DM Sans, sans-serif",
        fontSize: "15px",
      };
async function renderDiagrams() {
  for (const block of content.querySelectorAll<HTMLElement>(
    "pre code.language-mermaid",
  )) {
    const node = document.createElement("div");
    node.className = "mermaid";
    node.dataset.source = block.textContent || "";
    block.parentElement!.replaceWith(node);
  }
  const nodes = [...content.querySelectorAll<HTMLElement>(".mermaid")];
  if (!nodes.length) return;
  try {
    const { default: mermaid } = await import("mermaid");
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: "base",
      themeVariables: diagramTheme(),
    });
    for (const node of nodes) {
      node.removeAttribute("data-processed");
      node.textContent = node.dataset.source || "";
    }
    await mermaid.run({ nodes });
  } catch {
    // The diagram source stays readable if rendering fails.
  }
}

// Copy buttons on code blocks, and "Copy page", which copies the page's Markdown.
async function copy(button: HTMLButtonElement, text: Promise<string>) {
  if (button.disabled) return;
  button.disabled = true;
  const label = button.textContent;
  try {
    await navigator.clipboard.writeText(await text);
    button.textContent = "Copied";
  } catch {
    button.textContent = "Copy failed";
  }
  setTimeout(() => {
    button.textContent = label;
    button.disabled = false;
  }, 1600);
}
function addCopyButtons() {
  const agent = content.querySelector<HTMLButtonElement>(".copy-agent-link");
  if (agent && navigator.clipboard) agent.hidden = false;
  for (const pre of content.querySelectorAll<HTMLElement>(".prose pre")) {
    if (pre.querySelector(".copy-code")) continue;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "copy-code";
    button.textContent = "Copy";
    pre.append(button);
  }
}
content.addEventListener("click", (event) => {
  const target = event.target as Element;
  const agent = target.closest<HTMLButtonElement>(".copy-agent-link");
  if (agent?.dataset.link)
    void copy(agent, Promise.resolve(agent.dataset.link));
  const code = target.closest<HTMLButtonElement>(".copy-code");
  if (code)
    void copy(
      code,
      Promise.resolve(
        code.parentElement?.querySelector("code")?.innerText || "",
      ),
    );
  const page = target.closest<HTMLButtonElement>(".copy-page");
  if (page)
    void copy(
      page,
      fetch(page.dataset.markdown!).then((response) => {
        if (!response.ok) throw new Error(`Markdown ${response.status}`);
        return response.text();
      }),
    );
});

// "On this page" marks the section being read.
let outlineFrame = 0;
function markOutline() {
  outlineFrame = 0;
  const links = [...outline.querySelectorAll<HTMLAnchorElement>("a")];
  // A section is current once its heading reaches the top third of the window, and the last
  // one is current at the bottom of the page.
  const line = Math.max(140, innerHeight * 0.3);
  let current: HTMLAnchorElement | undefined;
  for (const link of links) {
    const heading = document.getElementById(
      decodeURIComponent(link.hash.slice(1)),
    );
    if (heading && heading.getBoundingClientRect().top < line) current = link;
  }
  if (innerHeight + scrollY >= document.documentElement.scrollHeight - 4)
    current = links.at(-1);
  for (const link of links) link.classList.toggle("active", link === current);
}
addEventListener(
  "scroll",
  () => (outlineFrame ||= requestAnimationFrame(markOutline)),
  { passive: true },
);

function preparePage() {
  addCopyButtons();
  markOutline();
  void renderDiagrams();
}

// Pages within the docs load in place; the sidebar is replaced only when the tab changes.
function updateNavigation(next: Document, url: URL) {
  tabs.innerHTML = next.querySelector("#tabs")!.innerHTML;
  const nextNavigation = next.querySelector<HTMLElement>("#navigation")!;
  const navigation = document.querySelector<HTMLElement>("#navigation")!;
  if (navigation.dataset.tab !== nextNavigation.dataset.tab) {
    navigation.replaceWith(document.importNode(nextNavigation, true));
    sidebar.scrollTop = 0;
    return;
  }
  for (const link of navigation.querySelectorAll<HTMLAnchorElement>("a")) {
    if (new URL(link.href).pathname === url.pathname) {
      link.setAttribute("aria-current", "page");
      const toggle = link
        .closest(".nav-branch")
        ?.querySelector<HTMLButtonElement>(".nav-toggle");
      if (toggle) setBranch(toggle, true);
    } else if (!link.closest(".sidebar-tabs"))
      link.removeAttribute("aria-current");
  }
  for (const link of navigation.querySelectorAll<HTMLAnchorElement>(
    ".sidebar-tabs a",
  ))
    if (link.dataset.tab === nextNavigation.dataset.tab)
      link.setAttribute("aria-current", "true");
    else link.removeAttribute("aria-current");
}

let navigation: AbortController | undefined;
async function showPage(url: URL, push: boolean) {
  navigation?.abort();
  const controller = new AbortController();
  navigation = controller;
  const response = await fetch(url.pathname, { signal: controller.signal });
  if (!response.ok) throw new Error(`Documentation page ${response.status}`);
  const next = new DOMParser().parseFromString(
    await response.text(),
    "text/html",
  );
  const nextContent = next.querySelector<HTMLElement>("#content");
  const nextOutline = next.querySelector<HTMLElement>("#page-outline");
  if (!nextContent || !nextOutline || !next.querySelector("#navigation"))
    throw new Error("Incomplete documentation page");
  if (controller.signal.aborted) return;
  content.innerHTML = nextContent.innerHTML;
  outline.innerHTML = nextOutline.innerHTML;
  document.title = next.title;
  for (const selector of [
    'meta[name="description"]',
    'link[rel="canonical"]',
    'meta[property^="og:"]',
  ]) {
    document.head
      .querySelectorAll(selector)
      .forEach((element) => element.remove());
    next.head
      .querySelectorAll(selector)
      .forEach((element) => document.head.append(element.cloneNode(true)));
  }
  updateNavigation(next, url);
  if (push) history.pushState(null, "", url.pathname + url.search + url.hash);
  setMenu(false);
  window.scrollTo(0, 0);
  content.focus({ preventScroll: true });
  preparePage();
  if (url.hash)
    document
      .getElementById(decodeURIComponent(url.hash.slice(1)))
      ?.scrollIntoView();
}

document.addEventListener("click", (event) => {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  )
    return;
  const link = (event.target as Element).closest<HTMLAnchorElement>("a[href]");
  if (!link || link.target || link.hasAttribute("download")) return;
  const url = new URL(link.href);
  if (url.origin !== location.origin || !pageForPath(url.pathname)) return;
  if (url.pathname === location.pathname && url.search === location.search) {
    setMenu(false);
    // A link to the page already open (the logo on the home page) scrolls to the top instead of
    // reloading. A link to a heading on it scrolls there as usual.
    if (!url.hash) {
      event.preventDefault();
      window.scrollTo({
        top: 0,
        behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "auto"
          : "smooth",
      });
    }
    return;
  }
  event.preventDefault();
  void showPage(url, true).catch((error) => {
    if (error?.name !== "AbortError") location.assign(url.href);
  });
});
window.addEventListener("popstate", () => {
  void showPage(new URL(location.href), false).catch(() => location.reload());
});

// Search: an index of every page and section, loaded the first time search opens.
type SearchEntry = {
  page: string;
  tab: string;
  path: string;
  section?: string;
  anchor?: string;
  text: string;
};
const dialog = document.querySelector<HTMLDialogElement>(".search-dialog")!;
const input = dialog.querySelector<HTMLInputElement>("input")!;
const results = dialog.querySelector<HTMLUListElement>("#search-results")!;
let searchIndex: Promise<SearchEntry[]> | undefined;
const loadIndex = () =>
  (searchIndex ??= fetch("/search-index.json")
    .then((response) => {
      if (!response.ok) throw new Error(`Search index ${response.status}`);
      return response.json();
    })
    .catch((error) => {
      searchIndex = undefined;
      throw error;
    }));
const suggestions = [
  "What is SEAL?",
  "Quickstart",
  "How SEAL Works",
  "Privacy",
  "Backup & Recovery",
  "How SEAL Compares",
];
let active = 0;

function rank(entries: SearchEntry[], query: string) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const ranked: { entry: SearchEntry; score: number }[] = [];
  for (const entry of entries) {
    const title = (entry.section ?? entry.page).toLowerCase();
    const page = entry.page.toLowerCase();
    const text = entry.text.toLowerCase();
    let score = entry.section ? 0 : 2;
    for (const term of terms) {
      const inTitle = title.indexOf(term);
      const inPage = page.indexOf(term);
      const inText = text.indexOf(term);
      if (inTitle < 0 && inPage < 0 && inText < 0) {
        score = -1;
        break;
      }
      if (inTitle >= 0)
        score += inTitle === 0 || /\W/.test(title[inTitle - 1]) ? 12 : 6;
      if (inPage >= 0) score += 3;
      if (inText >= 0) score += 1;
    }
    if (score > 0) ranked.push({ entry, score });
  }
  return ranked
    .sort((a, b) => b.score - a.score)
    .slice(0, 20)
    .map(({ entry }) => entry);
}

function highlight(text: string, terms: string[]) {
  let html = escapeHtml(text);
  for (const term of terms) {
    const pattern = escapeHtml(term).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    html = html.replace(new RegExp(`(${pattern})`, "gi"), "<mark>$1</mark>");
  }
  return html;
}

function snippet(text: string, terms: string[]) {
  const lower = text.toLowerCase();
  const at = Math.min(
    ...terms.map((term) => lower.indexOf(term)).filter((i) => i >= 0),
  );
  const start = Number.isFinite(at) ? Math.max(0, at - 50) : 0;
  return (start ? "…" : "") + text.slice(start, start + 150) + "…";
}

function showResults(entries: SearchEntry[], query: string) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  active = 0;
  if (!entries.length) {
    input.removeAttribute("aria-activedescendant");
    results.innerHTML = `<li class="search-empty">No results for “${escapeHtml(query)}”</li>`;
    return;
  }
  results.innerHTML = entries
    .map((entry, i) => {
      const href = entry.path + (entry.anchor ? `#${entry.anchor}` : "");
      const title = entry.section ?? entry.page;
      const trail = entry.section ? `${entry.tab} › ${entry.page}` : entry.tab;
      return `<li role="option" id="search-option-${i}" aria-selected="${i === 0}"><a href="${escapeHtml(href)}"><span class="result-trail">${escapeHtml(trail)}</span><strong>${highlight(title, terms)}</strong>${terms.length ? `<span class="result-text">${highlight(snippet(entry.text, terms), terms)}</span>` : ""}</a></li>`;
    })
    .join("");
  input.setAttribute("aria-activedescendant", "search-option-0");
}

// Enter waits for the results of what was typed, even before the index has loaded.
let searching: Promise<void> = Promise.resolve();
const refreshSearch = () => (searching = updateSearch());
async function updateSearch() {
  const query = input.value.trim();
  try {
    const entries = await loadIndex();
    if (query !== input.value.trim()) return;
    if (!query)
      return showResults(
        suggestions
          .map((label) => entries.find((e) => !e.section && e.page === label))
          .filter((entry): entry is SearchEntry => Boolean(entry)),
        "",
      );
    showResults(rank(entries, query), query);
  } catch {
    if (query !== input.value.trim()) return;
    input.removeAttribute("aria-activedescendant");
    results.innerHTML =
      '<li class="search-empty">Search is unavailable right now.</li>';
  }
}

function moveActive(step: number) {
  const options = [...results.querySelectorAll<HTMLElement>("[role=option]")];
  if (!options.length) return;
  active = (active + step + options.length) % options.length;
  options.forEach((option, i) =>
    option.setAttribute("aria-selected", String(i === active)),
  );
  options[active].scrollIntoView({ block: "nearest" });
  input.setAttribute("aria-activedescendant", options[active].id);
}

function openSearch() {
  if (dialog.open) return;
  setMenu(false);
  dialog.showModal();
  input.select();
  void refreshSearch();
}
document.querySelector(".search-button")!.addEventListener("click", openSearch);
input.addEventListener("input", () => void refreshSearch());
input.addEventListener("keydown", (event) => {
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    moveActive(event.key === "ArrowDown" ? 1 : -1);
  } else if (event.key === "Enter") {
    event.preventDefault();
    void searching.then(() =>
      results
        .querySelector<HTMLAnchorElement>(`#search-option-${active} a`)
        ?.click(),
    );
  }
});
results.addEventListener("click", (event) => {
  if ((event.target as Element).closest("a")) dialog.close();
});
dialog.addEventListener("click", (event) => {
  if (event.target === dialog) dialog.close();
});
document.addEventListener("keydown", (event) => {
  const typing = (event.target as Element).closest?.(
    "input, textarea, [contenteditable]",
  );
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    if (dialog.open) dialog.close();
    else openSearch();
  } else if (event.key === "/" && !typing && !dialog.open) {
    event.preventDefault();
    openSearch();
  } else if (event.key === "Escape" && sidebar.classList.contains("open"))
    setMenu(false);
});
if (!/Mac|iPhone|iPad/.test(navigator.platform))
  document.querySelector(".search-button kbd")!.textContent = "Ctrl K";

preparePage();

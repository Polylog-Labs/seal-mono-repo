import { execFileSync } from "node:child_process";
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

test("the solver payload and order terms in the spec match the SDK ABI", async () => {
  const abi = JSON.parse(
    await readFile(
      new URL(
        "../seal-pool/packages/sdk/src/abi/IntentAdapter.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const spec = await readFile(
    new URL("hash-based/SPEC.md", import.meta.url),
    "utf8",
  );
  const [intent] = abi.find((entry) => entry.name === "validate").inputs;
  const terms = intent.components.find((field) => field.name === "terms");
  for (const { internalType, components } of [intent, terms]) {
    const start = spec.indexOf(internalType + " {");
    assert.ok(start >= 0, `Missing ${internalType} in the specification`);
    const declaration = spec.slice(start, spec.indexOf("}", start) + 1);
    const fields = components.map(
      ({ internalType, name }) =>
        `${internalType.replace(/^struct /, "")} ${name};`,
    );
    assert.equal(
      declaration.replace(/\s+/g, " "),
      `${internalType} { ${fields.join(" ")} }`,
    );
  }
});

const { sealPool, chainId, relayerUrl } = JSON.parse(
  await readFile(
    new URL("../config/sepolia/testnet-config.json", import.meta.url),
    "utf8",
  ),
);

test("Sepolia deployment tables match the wallet and relayer", async () => {
  const { rfqCalldata } = JSON.parse(
    await readFile(
      new URL("../config/sepolia/relayer-pins.json", import.meta.url),
      "utf8",
    ),
  );
  const deployment = await readFile(
    new URL("protocol/DEPLOYMENTS.md", import.meta.url),
    "utf8",
  );
  const tables = marked.lexer(deployment).filter((t) => t.type === "table");
  const network = Object.fromEntries(
    tables[0].rows.map(([label, value]) => [
      label.text,
      value.text.replaceAll("`", ""),
    ]),
  );
  assert.equal(network["Chain ID"], String(chainId));
  assert.equal(
    network["Deployment block"],
    sealPool.deploymentBlock.toLocaleString("en-US"),
  );
  assert.equal(network.Relayer, relayerUrl);
  const contracts = tables
    .filter((t) => t.header[0].text === "Contract")
    .flatMap((t) =>
      t.rows.map(([name, value]) => [
        name.text.replaceAll("`", ""),
        value.text.replaceAll("`", ""),
      ]),
    );
  assert.equal(new Set(contracts.map(([name]) => name)).size, contracts.length);
  assert.deepEqual(Object.fromEntries(contracts), {
    SealPool: sealPool.pool,
    "Hasher (Poseidon1)": sealPool.hasher,
    "Transact verifier": sealPool.transactVerifier,
    "Transact constraints": sealPool.transactStage,
    "Consolidate verifier": sealPool.consolidateVerifier,
    "Consolidate constraints": sealPool.consolidateStage,
    BatchSettlement: sealPool.batchSettlement,
    "Sixteen-slot root verifier": sealPool.aggregateVerifier,
    "Pool manager": sealPool.poolManager,
    "Intent adapter": sealPool.intentAdapter,
    "RFQ adapter": sealPool.rfqAdapter,
    "Deposit adapter (sponsored deposits)": sealPool.depositAdapter,
    "Conversion adapter": sealPool.convertAdapter,
    "Call adapter": sealPool.callAdapter,
    "Route solver": sealPool.routeSolver,
    "Deposit-address factory": sealPool.depositAddressFactory,
    "Deposit-address implementation": sealPool.depositAddressImplementation,
    "RFQ calldata": rfqCalldata,
  });
  assert.ok(
    deployment.includes(
      `https://sepolia.etherscan.io/address/${sealPool.aavePool}`,
    ),
  );
});

test("Sepolia guides match registered assets and lending modes", async () => {
  const assets = new Map();
  for (const { symbol, mode, token } of sealPool.positions) {
    if (!assets.has(symbol))
      assets.set(symbol, {
        address: BigInt(token) === 0n ? "native" : token.toLowerCase(),
        modes: [],
      });
    assets.get(symbol).modes.push(mode);
  }
  const rows = async (file, column) => {
    const tokens = marked.lexer(
      await readFile(new URL(file, import.meta.url), "utf8"),
    );
    const table = tokens.find(
      (t) => t.type === "table" && t.header[0].text === column,
    );
    assert.ok(table, `Missing ${column} table in ${file}`);
    return table.rows.map((row) => row.map((cell) => cell.text));
  };
  const networks = await rows("guides/NETWORKS.md", "Environment");
  const sepolia = networks.find(([name]) => name === "Sepolia testnet");
  assert.ok(sepolia, "Missing Sepolia network");
  const list = (cell) =>
    cell
      .split(",")
      .map((s) => s.trim())
      .sort();
  assert.deepEqual(
    list(sepolia[1]),
    [...assets.keys()].sort(),
    "Sepolia assets",
  );
  assert.deepEqual(
    list(sepolia[2]),
    [...assets.keys()]
      .filter((symbol) => assets.get(symbol).modes.includes("aave"))
      .sort(),
    "Sepolia Earn assets",
  );

  const positions = await rows("protocol/DEPLOYMENTS.md", "Token");
  assert.deepEqual(
    positions.map(([symbol]) => symbol).sort(),
    [...assets.keys()].sort(),
  );
  for (const [symbol, address, modes] of positions) {
    const expected = assets.get(symbol);
    assert.equal(
      address.replaceAll("`", "").toLowerCase(),
      expected.address,
      symbol,
    );
    assert.deepEqual(list(modes.toLowerCase()), expected.modes.sort(), symbol);
  }
});

const standaloneGuides = [
  "SOUNDNESS.md",
  "ZK.md",
  "../intent-service-rs/README.md",
  "../intent-service-rs/SETUP.md",
];
test("standalone guides link to existing Markdown sections", async () => {
  for (const file of standaloneGuides) {
    const source = new URL(file, import.meta.url);
    const tokens = marked.lexer(await readFile(source, "utf8"));
    const links = [];
    marked.walkTokens(tokens, (token) => {
      if (
        token.type === "link" &&
        !/^[a-z]+:/i.test(token.href) &&
        token.href.includes("#")
      )
        links.push(token.href);
    });
    for (const href of links) {
      const target = new URL(href, source);
      const headings = marked
        .lexer(await readFile(target, "utf8"))
        .filter((token) => token.type === "heading")
        .map((h) =>
          h.text
            .toLowerCase()
            .replace(/[^a-z0-9 -]/g, "")
            .replaceAll(" ", "-"),
        );
      assert.ok(
        headings.includes(target.hash.slice(1)),
        `${file}: missing ${href}`,
      );
    }
  }
});

test("documented just commands name available recipes", async () => {
  const recipes = new Set(
    execFileSync("just", ["--summary"], {
      cwd: new URL("../", import.meta.url),
      encoding: "utf8",
    })
      .trim()
      .split(/\s+/),
  );
  for (const file of [
    ...pages.map((page) => page.source),
    ...standaloneGuides,
  ]) {
    const markdown = await readFile(new URL(file, import.meta.url), "utf8");
    marked.walkTokens(marked.lexer(markdown), (token) => {
      if (token.type !== "code" && token.type !== "codespan") return;
      for (const [, recipe] of token.text.matchAll(
        /^\s*just\s+([a-z][\w-]*)/gm,
      ))
        assert.ok(recipes.has(recipe), `${file}: unknown recipe ${recipe}`);
    });
  }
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
    const link = "https://docs.sealpool.app/agents.json";
    const html = rendered.get("AGENT_CLI");
    assert.ok(html.includes(`data-link="${link}"`));
    assert.ok(html.includes('href="/agents.json"'));
    assert.ok(llms.includes(link));
    const tutorial = await (
      await fetch(new URL("/agents/index.md", origin))
    ).text();
    assert.ok(tutorial.includes(link));
    const guide = await fetch(new URL("/agents.json", origin));
    assert.match(guide.headers.get("content-type"), /application\/json/);
    const {
      schemaVersion,
      url,
      networks,
      funding,
      outcomes,
      localWallet,
      skill,
    } = await guide.json();
    assert.equal(schemaVersion, 1);
    assert.equal(url, link);
    assert.equal(funding.mode, "idle");
    for (const { fundingEnabled } of Object.values(networks))
      assert.equal(fundingEnabled, false);
    const commands = tutorial.replace(/\\\n\s*/g, "");
    assert.ok(commands.includes(localWallet.demo));
    assert.ok(commands.includes(localWallet.snapshot));
    assert.ok(commands.includes(skill.inspect));
    assert.ok(commands.includes(skill.install));
    const path = `/skills/${skill.name}/SKILL.md`;
    assert.equal(skill.url, `https://docs.sealpool.app${path}`);
    assert.ok(html.includes(`href="${skill.url}"`));
    const skillFile = await fetch(new URL(path, origin));
    assert.equal(skillFile.status, 200);
    assert.ok(
      (await skillFile.text()).startsWith(`---\nname: ${skill.name}\n`),
    );
    for (const { example, check, steps } of Object.values(outcomes)) {
      assert.ok(commands.includes(example), example);
      assert.ok(commands.includes(check), check);
      for (const step of steps)
        if (step.review) assert.ok(commands.includes(step.review), step.review);
    }
    for (const step of [...funding.steps, ...funding.walletSweep.steps])
      if (step.testCommand)
        assert.ok(commands.includes(step.testCommand), step.testCommand);
  } finally {
    await server.close();
  }
});

test("dates appear only in the whitepaper and launch gate records", async () => {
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
    let text = (await readFile(root + name, "utf8"))
      .replace(/\]\([^)]*\)/g, "]")
      .replace(/https?:\/\/\S+/g, "");
    // The launch guide requires a full commit and date in each passed gate's final cell.
    if (name === "operations/MAINNET_RELEASE.md")
      text = text.replace(
        /^(\| (?:Build|Tests|Fork rehearsal|Sepolia|Deployment check) \| [^|\n]+ \| `[0-9a-f]{40}`), 20\d{2}-\d{2}-\d{2} \|$/gm,
        "$1 |",
      );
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

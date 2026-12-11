// Proves in real browsers with Playwright (docs/SPEC.md §7): serves index.html, worker.js and the
// two WASM packages, and in each browser (headless) proves the witnesses that
// scripts/e2e-browser.sh prepared, in the page's Web Worker:
//   node browser-test.ts WASM_DIR WORK_DIR BROWSER...   (chromium, firefox, webkit)
// WASM_DIR holds pkg/ and pkg-threads/ (scripts/wasm.sh). Each browser loads the page twice:
//   /mt/  cross-origin isolated (COOP + COEP): the multi-threaded package proves
//         WORK_DIR/BROWSER-{transact,consolidate}-witness.json into BROWSER-{transact,consolidate}.json,
//         which the shell script submits to SealPool;
//   /st/  not isolated: the single-threaded package proves the transact witness again into
//         BROWSER-transact-st.json (measured, not submitted).
// Time, peak WASM memory and thread count per proof go to WORK_DIR/browsers.txt.
import { appendFileSync, createReadStream, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, firefox, webkit } from "playwright";

const [wasmDir, work, ...names] = process.argv.slice(2);
if (!names.length) {
  console.error("usage: node browser-test.ts WASM_DIR WORK_DIR BROWSER...");
  process.exit(2);
}
const here = dirname(fileURLToPath(import.meta.url));
const engines = { chromium, firefox, webkit };
const types = { ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm", ".ts": "text/plain" };
// Each proof is well under this bound in every browser measured (README).
const PROOF_TIMEOUT_MS = 300_000;
// Cross-origin isolation, which SharedArrayBuffer (WASM threads) needs.
const ISOLATED = { "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp" };

// /MODE/pkg*/... from WASM_DIR, /MODE/... from this directory; MODE mt is isolated, st is not.
const server = createServer((req, res) => {
  const m = /^\/(mt|st)(\/.*)$/.exec(normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)));
  if (!m || m[2].includes("..")) {
    res.writeHead(404).end();
    return;
  }
  const path = m[2] === "/" ? "/index.html" : m[2];
  const file = /^\/pkg(-threads)?\//.test(path) ? join(wasmDir, path) : join(here, path);
  if (!existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, {
    "content-type": types[extname(file)] ?? "application/octet-stream",
    ...(m[1] === "mt" ? ISOLATED : {}),
  });
  createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

// Loads the page in MODE and proves KIND from the witness file; returns the worker's reply.
async function prove(page, mode, kind) {
  const witness = readFileSync(join(work, `${page.seal}-${kind}-witness.json`), "utf8");
  return Promise.race([
    page.evaluate(([k, w]) => window.sealProve(k, w), [kind, witness]),
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${mode} ${kind}: timeout`)), PROOF_TIMEOUT_MS)),
  ]);
}

let failed = false;
for (const name of names) {
  const browser = await engines[name].launch({ headless: true });
  const version = browser.version();
  try {
    for (const [mode, kinds, suffix] of [["mt", ["transact", "consolidate"], ""], ["st", ["transact"], "-st"]]) {
      const page = await browser.newPage();
      page.seal = name;
      page.on("pageerror", (e) => console.error(`[${name} ${mode}] page error: ${e.message}`));
      page.on("console", (m) => m.type() === "error" && console.error(`[${name} ${mode}] console: ${m.text()}`));
      await page.goto(`${base}/${mode}/`);
      await page.waitForFunction(() => window.sealReady === true);
      for (const kind of kinds) {
        const reply = await prove(page, mode, kind);
        writeFileSync(join(work, `${name}-${kind}${suffix}.json`), JSON.stringify(reply.result, null, 2));
        const line = `${name} ${version} ${kind}, ${reply.threads} thread${reply.threads > 1 ? "s" : ""}: ${(reply.ms / 1000).toFixed(2)} s, peak WASM memory ${(reply.memoryBytes / 2 ** 20).toFixed(0)} MiB`;
        console.log(line);
        appendFileSync(join(work, "browsers.txt"), line + "\n");
      }
      await page.close();
    }
  } catch (e) {
    console.error(`FAIL [${name}]: ${e.message}`);
    failed = true;
  } finally {
    await browser.close();
  }
}
server.close();
process.exit(failed ? 1 : 0);

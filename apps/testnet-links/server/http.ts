import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import { extname, join } from "node:path";
import { Problem } from "./inventory.ts";

interface Site {
  assets: string;
  origin: string;
  api(method: string, path: string, body: Record<string, unknown>): unknown;
}

const mime: Record<string, string> = {
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
  ".svg": "image/svg+xml",
};
async function body(req: IncomingMessage) {
  if (req.headers["content-type"] !== "application/json")
    throw new Problem(415, "JSON required.");
  let text = "";
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 2048) throw new Problem(413, "Request too large.");
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return parsed;
  } catch {}
  throw new Problem(400, "Invalid request.");
}

export function site({ assets, origin, api }: Site) {
  const base = new URL(origin);
  if (
    base.origin !== origin ||
    (base.protocol !== "https:" &&
      !(base.protocol === "http:" && base.hostname === "127.0.0.1"))
  )
    throw new Error(
      "Use the exact public HTTPS origin or http://127.0.0.1 with a port",
    );
  const files = new Map<string, Buffer>();
  for (const file of readdirSync(assets, {
    recursive: true,
    encoding: "utf8",
  })) {
    if (
      file === "index.html" ||
      (file.startsWith("assets/") && mime[extname(file)])
    )
      files.set(
        file === "index.html" ? "/" : "/" + file,
        readFileSync(join(assets, file)),
      );
  }
  if (!files.has("/")) throw new Error("Build the two pages first");
  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; object-src 'none'",
    );
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    try {
      const path = req.url ?? "";
      if (
        req.headers.host !== base.host ||
        (req.method === "POST" && req.headers.origin !== origin)
      )
        throw new Problem(403, "Open this page at its configured address.");
      if (req.method === "GET" && files.has(path)) {
        res.setHeader(
          "Content-Type",
          mime[extname(path)] ?? "text/html; charset=utf-8",
        );
        res.end(files.get(path));
        return;
      }
      const request = req.method === "POST" ? await body(req) : {};
      const answer = await api(req.method ?? "", path, request);
      if (answer === undefined) throw new Problem(404, "Unknown route.");
      res.end(JSON.stringify(answer));
    } catch (e) {
      // Never include RPC responses, claim links, input or client details in diagnostics.
      res.statusCode = e instanceof Problem ? e.status : 500;
      res.end(
        JSON.stringify({
          message:
            e instanceof Problem
              ? e.message
              : "Could not complete this request. Please retry.",
        }),
      );
    }
  });
}

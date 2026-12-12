#!/usr/bin/env node
// PROTOTYPE — throwaway. Serves the onflare.dev landing variants.
// Usage: npm run prototype  →  http://localhost:4477/?variant=console|rfc|atlas
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT ? Number(process.env.PORT) : 4477;
const VARIANTS = new Set(["pro", "console", "rfc", "atlas"]);
const DEFAULT_VARIANT = "pro";

const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const path = url.pathname;

  try {
    if (path === "/" || path === "/index.html") {
      const v = VARIANTS.has(url.searchParams.get("variant"))
        ? url.searchParams.get("variant")
        : DEFAULT_VARIANT;
      return send(res, await readFile(join(root, `${v}.html`)), "text/html; charset=utf-8");
    }
    if (path === "/mail" || path === "/mail/") {
      // Prototype handoff: in production this is the OpenAgentMail product page.
      return send(res, await readFile(join(root, "mail-stub.html")), "text/html; charset=utf-8");
    }
    if (path === "/switcher.js") {
      return send(res, await readFile(join(root, "switcher.js")), types[".js"]);
    }
    // anything else under prototype/ (fonts etc.), flat, no traversal
    const safe = path.replace(/[^a-zA-Z0-9._-]/g, "");
    if (safe && safe !== path.slice(1)) throw new Error("bad path");
    const file = join(root, safe);
    const ext = safe.slice(safe.lastIndexOf("."));
    return send(res, await readFile(file), types[ext] ?? "application/octet-stream");
  } catch {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("404 — prototype");
  }
}).listen(PORT, () => {
  console.log(`prototype → http://localhost:${PORT}/?variant=${DEFAULT_VARIANT}`);
  console.log(`variants: ${[...VARIANTS].join(", ")}`);
});

function send(res, body, type) {
  res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
}

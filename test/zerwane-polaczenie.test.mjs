// Regresja 1.5.1: CBOSA potrafi zamknac gniazdo bez odpowiedzi ("socket hang up", zgloszone
// na zywo z PL 2026-12-02). Konektor ponawia zapytanie (max 2x) tylko przy bledach sieci;
// bledy HTTP (np. 403) nie sa ponawiane.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LISTA = readFileSync(join(ROOT, "test", "fixtures", "search-results.html"), "utf-8");
const DOKUMENT = readFileSync(join(ROOT, "test", "fixtures", "doc-8889489BE0.html"), "utf-8");

async function atrapa(obsluga) {
  const s = http.createServer((req, res) => obsluga(req, res));
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${s.address().port}`, zamknij: () => s.close() };
}

async function klient(base) {
  const t = new StdioClientTransport({
    command: process.execPath, args: [join(ROOT, "dist", "index.js")],
    env: { ...process.env, CBOSA_BASE_URL: base }, stderr: "ignore",
  });
  const c = new Client({ name: "t", version: "1" });
  await c.connect(t);
  return c;
}

test("pierwsze polaczenie zerwane (socket hang up) -> ponowienie i wyniki", { timeout: 60000 }, async () => {
  let posty = 0;
  const a = await atrapa((req, res) => {
    if (req.url.startsWith("/cbo/search") && ++posty === 1) { req.socket.destroy(); return; }
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/html;charset=UTF-8" });
      res.end(req.url.startsWith("/doc/") ? DOKUMENT : LISTA);
    });
  });
  const c = await klient(a.base);
  try {
    const r = await c.callTool({ name: "search", arguments: { query: "należyta staranność", symbol: "6110" } });
    assert.notEqual(r.isError, true, String(r.content?.[0]?.text).slice(0, 300));
    assert.equal(posty, 2, "jedno ponowienie POST /cbo/search");
    assert.match(String(r.content[0].text), /Znaleziono/);
  } finally { await c.close(); a.zamknij(); }
});

test("403 nie jest ponawiane", { timeout: 60000 }, async () => {
  let posty = 0;
  const a = await atrapa((req, res) => {
    req.resume();
    req.on("end", () => { if (req.url.startsWith("/cbo/search")) posty++; res.writeHead(403); res.end("Forbidden"); });
  });
  const c = await klient(a.base);
  try {
    const r = await c.callTool({ name: "search", arguments: { query: "test" } });
    assert.equal(r.isError, true);
    assert.equal(posty, 1);
  } finally { await c.close(); a.zamknij(); }
});

test("CBOSA zawsze zrywa polaczenie -> source_unreachable (po 3 probach), nie 'sprobuj za chwile'", { timeout: 60000 }, async () => {
  let posty = 0;
  const a = await atrapa((req) => { if (req.url.startsWith("/cbo/search")) posty++; req.socket.destroy(); });
  const c = await klient(a.base);
  try {
    const r = await c.callTool({ name: "search", arguments: { query: "test" } });
    assert.equal(r.isError, true);
    assert.equal(r.structuredContent.error_code, "source_unreachable");
    assert.equal(posty, 3, "1 proba + 2 ponowienia");
    assert.match(r.structuredContent.text, /niedostepna z tej sieci/);
  } finally { await c.close(); a.zamknij(); }
});

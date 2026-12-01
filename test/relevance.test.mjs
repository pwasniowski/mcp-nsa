// Trafnosc i czytelnosc wynikow (1.5.0) - offline, na zrzutach CBOSA z test/fixtures.
//
// Zgloszenia uzytkownika z testu na zywo:
//   1. dlugie zapytanie + dateFrom -> 0 wynikow (krotkie -> 7710): CBOSA = AND wszystkich slow;
//      konektor ma sam zlagodzic zapytanie i POWIEDZIEC o tym,
//   2. "Fragment" w wyniku pokazywal sklad orzekajacy zamiast tematu,
//   3. brak filtrow tematycznych (symbol, hasla, organ, rodzaj),
//   4. get_judgment ucinal tresc na 2000 znakach, bez sekcji i offsetu.
// Run: npm run test:e2e (wymaga npm run build)

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const M = require(join(ROOT, "dist", "index.js"));
const LISTA = readFileSync(join(ROOT, "test", "fixtures", "search-results.html"), "utf-8");
const DOKUMENT = readFileSync(join(ROOT, "test", "fixtures", "doc-8889489BE0.html"), "utf-8");
const ZERO =
  "<html><body><p>Nie znaleziono orzeczeń spełniających podany warunek!</p></body></html>";

// --- parsery ---------------------------------------------------------------------------

test("lista: 10 trafien z sygnatura/rodzajem/sadem/data/fragmentem, bez orzeczen powiazanych", () => {
  const l = M.parseSearchList(LISTA);
  assert.equal(l.length, 10);
  assert.ok(!l.some((e) => e.doc_id === "87DF763F6B"), "orzeczenie powiazane nie jest trafieniem");
  const nsa = l.find((e) => e.doc_id === "74ABD7EEA6");
  assert.equal(nsa.case_number, "I FSK 1101/23");
  assert.equal(nsa.decision_type, "Wyrok");
  assert.equal(nsa.court, "Naczelny Sąd Administracyjny");
  assert.equal(nsa.judgment_date, "2026-07-07");
  assert.match(nsa.snippet, /podatku od towarów i usług/);
  assert.deepEqual(nsa.related, ["87DF763F6B"]);
  assert.equal(l[0].court, "Wojewódzki Sąd Administracyjny w Gdańsku");
  assert.deepEqual(M.extractConditions(LISTA), ["Szukane słowa[podatek]"]);
});

test("dokument: hasla (wszystkie), symbole, organ, wynik, przepisy, sekcje", () => {
  const d = M.parseJudgmentHtml(DOKUMENT, "8889489BE0");
  assert.deepEqual(d.keywords, ["Podatek dochodowy od osób fizycznych", "Interpretacje podatkowe"]);
  assert.match(d.symbols[0], /^6112 Podatek dochodowy od osób fizycznych/);
  assert.equal(d.symbols[1], "6560");
  assert.match(d.organ, /Dyrektor Krajowej Informacji Skarbowej/);
  assert.equal(d.result, "uchylono zaskarżony wyrok i interpretację indywidualną");
  assert.match(d.legal_bases, /Dz\.U\. 2016 poz 2032/);
  assert.equal(d.decision_type, "Wyrok");
  assert.deepEqual(d.sections.map((s) => s.key), ["sentencja", "uzasadnienie"]);
  const uz = d.sections[1];
  assert.match(d.text.slice(uz.index, uz.index + 40), /^--- UZASADNIENIE ---/);
});

test("przedmiot sprawy pomija sklad orzekajacy", () => {
  const d = M.parseJudgmentHtml(DOKUMENT, "8889489BE0");
  const s = M.subjectSnippet(d);
  assert.doesNotMatch(s, /w składzie|Przewodniczący/);
  assert.match(s, /w przedmiocie podatku dochodowego/);
});

test("lagodzenie zapytania: bez slow nieznaczacych, potem 4 i 2 pierwsze terminy", () => {
  const r = M.relaxedQueries("wyroki dotyczące należytej staranności kontrahenta w podatku VAT a prawo do odliczenia");
  assert.equal(r[0], "należytej staranności kontrahenta podatku VAT prawo odliczenia");
  assert.equal(r[1], "należytej staranności kontrahenta podatku");
  assert.equal(r[2], "należytej staranności");
  assert.deepEqual(M.relaxedQueries("VAT"), []);
});

test("daty: normalizacja do YYYY-MM-DD", () => {
  assert.equal(M.normalizeDate("2019-01-01"), "2019-01-01");
  assert.equal(M.normalizeDate("2019"), "2019-01-01");
  assert.equal(M.normalizeDate("2019", true), "2019-12-31");
  assert.equal(M.normalizeDate("5.3.2020"), "2020-03-05");
  assert.equal(M.normalizeDate("2020-02", true), "2020-02-29");
  assert.equal(M.normalizeDate("wczoraj"), null);
});

test("formularz: nowe filtry tylko gdy podane; rodzaj domyslnie 'dowolny'", () => {
  const f0 = M.buildSearchForm({ query: "x" });
  assert.equal(f0.rodzaj, "dowolny");
  assert.equal(f0.symbole, "");
  assert.ok(!("hasla" in f0) && !("rodzajOrganu" in f0));
  const f = M.buildSearchForm({ symbol: "6110", keywords: "Podatek od towarów i usług", organ: "Dyrektor Izby Administracji Skarbowej", judgmentType: "Wyrok" });
  assert.equal(f.symbole, "6110");
  assert.equal(f.hasla, "Podatek od towarów i usług");
  assert.equal(f.rodzajOrganu, "Dyrektor Izby Administracji Skarbowej");
  assert.equal(f.rodzaj, "Wyrok");
});

// --- przez protokol MCP, na atrapie CBOSA ------------------------------------------------

async function atrapa(obsluga) {
  const posty = [];
  const s = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.method === "POST") posty.push(Object.fromEntries(new URLSearchParams(body)));
      const [status, html] = obsluga(req, body);
      res.writeHead(status, { "content-type": "text/html;charset=UTF-8" });
      res.end(html);
    });
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const t = new StdioClientTransport({
    command: process.execPath,
    args: [join(ROOT, "dist", "index.js")],
    env: { ...process.env, CBOSA_BASE_URL: `http://127.0.0.1:${s.address().port}` },
    stderr: "ignore",
  });
  const c = new Client({ name: "relevance", version: "1" });
  await c.connect(t);
  return { c, posty, zamknij: async () => { await c.close(); s.close(); } };
}

// Atrapa: dlugie zapytanie (>2 slowa) -> zero; krotkie -> lista.
const andWszystkichSlow = (req, body) => {
  if (req.url.startsWith("/doc/")) return [200, DOKUMENT];
  const q = new URLSearchParams(body).get("wszystkieSlowa") ?? "";
  return [200, q.split(/\s+/).filter(Boolean).length > 2 ? ZERO : LISTA];
};

test("0 wynikow na dlugim zapytaniu -> automatyczne zlagodzenie, jawnie w tekscie i structuredContent", async () => {
  const { c, posty, zamknij } = await atrapa(andWszystkichSlow);
  try {
    const r = await c.callTool({
      name: "search",
      arguments: { query: "należyta staranność kontrahenta w podatku VAT a prawo do odliczenia", dateFrom: "2020" },
    });
    assert.notEqual(r.isError, true, r.content[0].text);
    const rel = r.structuredContent.query_relaxation;
    assert.ok(rel, "brak query_relaxation");
    assert.equal(rel.used, "należyta staranność");
    assert.equal(rel.attempts[0].total, 0);
    assert.match(r.content[0].text, /UWAGA: zapytanie .* dalo 0 wynikow/);
    assert.ok(posty.every((p) => p.odDaty === "2020-01-01"), "data znormalizowana i utrzymana w kazdej probie");
    assert.equal(r.structuredContent.citations.length, 10);
  } finally {
    await zamknij();
  }
});

test("wynik search pokazuje hasla/symbol/organ i przedmiot - nie sklad orzekajacy", async () => {
  const { c, zamknij } = await atrapa(andWszystkichSlow);
  try {
    const r = await c.callTool({ name: "search", arguments: { query: "podatek", symbol: "6112" } });
    const t = r.content[0].text;
    assert.match(t, /Hasla tematyczne: Podatek dochodowy od osób fizycznych; Interpretacje podatkowe/);
    assert.match(t, /Symbol: 6112/);
    assert.match(t, /Organ: Dyrektor Krajowej Informacji Skarbowej/);
    assert.match(t, /Przedmiot: w sprawie ze skargi/);
    assert.match(t, /Warunki zastosowane przez CBOSA: Szukane słowa\[podatek\]/);
    const cit = r.structuredContent.citations[0];
    assert.doesNotMatch(cit.snippet, /w składzie/);
    assert.deepEqual(cit.keywords, ["Podatek dochodowy od osób fizycznych", "Interpretacje podatkowe"]);
    assert.equal(r.structuredContent.query_relaxation, null);
  } finally {
    await zamknij();
  }
});

test("prawdziwe zero po wszystkich probach -> podpowiedzi, bez bledu", async () => {
  const { c, zamknij } = await atrapa((req) => (req.url.startsWith("/doc/") ? [200, DOKUMENT] : [200, ZERO]));
  try {
    const r = await c.callTool({ name: "search", arguments: { query: "qzx wvk jhh plm", dateFrom: "2024-01-01" } });
    assert.notEqual(r.isError, true);
    assert.match(r.content[0].text, /Brak wynikow/);
    assert.match(r.content[0].text, /AND/);
    assert.match(r.content[0].text, /zakres dat/);
  } finally {
    await zamknij();
  }
});

test("zla data -> invalid_args (zamiast cichego 0 z CBOSA)", async () => {
  const { c, posty, zamknij } = await atrapa(andWszystkichSlow);
  try {
    const r = await c.callTool({ name: "search", arguments: { query: "VAT", dateFrom: "od 2019" } });
    assert.equal(r.structuredContent?.error_code, "invalid_args");
    assert.equal(posty.length, 0);
  } finally {
    await zamknij();
  }
});

test("get_judgment: mapa sekcji, section=uzasadnienie, offset, maxChars, section=hasla", async () => {
  const { c, zamknij } = await atrapa(andWszystkichSlow);
  try {
    const r0 = await c.callTool({ name: "get_judgment", arguments: { doc_id: "8889489BE0" } });
    const sc0 = r0.structuredContent;
    assert.deepEqual(sc0.sections.map((s) => s.key), ["sentencja", "uzasadnienie"]);
    assert.equal(sc0.text_slice.start, 0);
    assert.equal(sc0.text_slice.end, 10000, "domyslnie 10000 znakow, nie 2000");
    assert.equal(sc0.text_slice.next_offset, 10000);
    assert.match(r0.content[0].text, /Mapa dokumentu/);

    const r1 = await c.callTool({ name: "get_judgment", arguments: { doc_id: "8889489BE0", section: "uzasadnienie", maxChars: 800 } });
    const uz = sc0.sections.find((s) => s.key === "uzasadnienie");
    assert.equal(r1.structuredContent.text_slice.start, uz.start);
    assert.equal(r1.structuredContent.text_slice.end, uz.start + 800);
    assert.match(r1.content[0].text, /--- UZASADNIENIE ---/);

    const r2 = await c.callTool({ name: "get_judgment", arguments: { doc_id: "8889489BE0", offset: 50000 } });
    assert.equal(r2.structuredContent.text_slice.start, 50000);
    assert.equal(r2.structuredContent.text_slice.next_offset, null);

    const r3 = await c.callTool({ name: "get_judgment", arguments: { doc_id: "8889489BE0", section: "hasla" } });
    assert.match(r3.content[0].text, /Hasla tem\. : Podatek dochodowy od osób fizycznych; Interpretacje podatkowe/);
    assert.doesNotMatch(r3.content[0].text, /--- Tresc/);

    const r4 = await c.callTool({ name: "get_judgment", arguments: { doc_id: "8889489BE0", section: "tezy" } });
    assert.match(r4.content[0].text, /Brak sekcji 'tezy'/);
    assert.equal(r4.structuredContent.text_slice.section_missing, "tezy");
  } finally {
    await zamknij();
  }
});

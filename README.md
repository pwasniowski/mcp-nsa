# mcp-nsa

## Instalacja (zalecana, Windows / macOS / Linux)

Jednorazowo w terminalu (wymaga Node.js 20+):

```bash
npm install -g https://github.com/pwasniowski/mcp-nsa/archive/refs/heads/main.tar.gz
```

Potem w `claude_desktop_config.json` (sciezke do folderu sprawdzisz komenda `npm root -g`):

```json
"nsa": { "command": "node", "args": ["<npm root -g>/@legal-link/mcp-nsa/dist/index.js"] }
```

Windows, domyslnie: `C:\\Users\\<uzytkownik>\\AppData\\Roaming\\npm\\node_modules\\@legal-link\\mcp-nsa\\dist\\index.js`.
Aktualizacja: ta sama komenda `npm install -g ...`, potem restart Claude.

Gotowy `dist/` jest w repozytorium, wiec instalacja niczego nie kompiluje (kilka sekund).
Uruchamianie przez `npx -y github:...` (opisane nizej) tez dziala, ale przy pierwszym starcie
bywa wolniejsze niz limit startu Claude Desktop.


## Installation (one command)

Run straight from GitHub (no npm release needed; npm clones the repo and builds it via `prepare`):

```bash
npx -y github:pwasniowski/mcp-nsa
```

Claude Desktop (`claude_desktop_config.json`, section `mcpServers`):

```json
{
  "mcpServers": {
    "mcp-nsa": {
      "command": "npx",
      "args": ["-y", "github:pwasniowski/mcp-nsa"]
    }
  }
}
```

Once published to npm as `@legal-link/mcp-nsa`, `npx -y @legal-link/mcp-nsa` works the same way
(MCP Registry name: `io.github.pwasniowski/mcp-nsa`).

(Building from source - below.)

[![MCP](https://img.shields.io/badge/MCP-Server-blue)](https://modelcontextprotocol.io) [![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE) [![Node](https://img.shields.io/badge/Node-18%2B-brightgreen)](https://nodejs.org)

MCP server for the case law of the Polish administrative courts -
Naczelny Sad Administracyjny / NSA (Supreme Administrative Court) + 16 Wojewodzkie Sady Administracyjne / WSA (regional administrative courts) - via **CBOSA** (Centralna Baza Orzeczen Sadow Administracyjnych - the administrative courts' central case-law database)
(`orzeczenia.nsa.gov.pl`).

## Why

SAOS (the common-courts case-law analysis system) **does not index the administrative courts**.
Yet that is exactly where the substantive case law lives:

- **GDPR / data protection** - decisions of the President of UODO appealed to the WSA, cassation appeals to the NSA
- **Taxes** - individual tax rulings, decisions of tax authorities
- **Customs and excise**
- **Administrative permits, concessions**
- **Review of public-administration activity**

`mcp-nsa` closes this gap. Coverage: **2,390,000+ rulings** (verified live 2026-07-08 across the full date range), from 1981 to today.

## Tools

- **`search(query, caseNumber?, court?, dateFrom?, dateTo?, pageNumber?, symbol?, keywords?, organ?, judgmentType?)`**
  - one page of 10 hits (case number, type, court, date, CBOSA's own text excerpt around the hit);
    for the first 5 also case symbol, subject keywords (hasla tematyczne), challenged authority,
    outcome and the thesis / subject of the case - enough to judge relevance.
  - `query` is CBOSA's "all words" field (AND, with inflection). When a long query returns 0,
    the server retries with a relaxed query (no stop-words, then the first 4 / 2 terms) and says
    so (`structuredContent.query_relaxation`).
  - topic filters: `symbol` (e.g. `6110` VAT), `keywords` (CBOSA subject keyword), `organ`,
    `judgmentType` (Wyrok / Postanowienie / Uchwała). CBOSA sorts by date, not relevance.
  - dates: `YYYY-MM-DD` (also `YYYY`, `YYYY-MM`, `DD.MM.YYYY`); an unreadable date is `invalid_args`.
- **`get_judgment(doc_id, section?, offset?, maxChars?)`** - ruling by 10-character hex doc_id
  (from the CBOSA URL, e.g. `7E50984BB7`): metadata, a section map (tezy / sentencja /
  uzasadnienie / zdanie_odrebne with character offsets) and a text window (default 10 000,
  max 50 000 chars). `section="uzasadnienie"` jumps to the court's reasoning,
  `section="hasla"` returns metadata only; continue with `offset`.
- **`search_by_case(caseNumber)`** - shortcut: search by case number
  (e.g. `III OSK 1377/23`, `I SA/Gl 659/22`).

Every response contains `structuredContent.citations` with the fields:
`title`, `url` (CBOSA), `case_number`, `court`, `judgment_date`,
`decision_type`, `snippet`, `doc_id`. Patron reads this field automatically
and surfaces it in the UI panel as the section **"Rulings from CBOSA (NSA / WSA - administrative courts)"**.

## Stack

- Node 18+
- `@modelcontextprotocol/sdk`
- Stdio transport
- `https` + regex HTML parser (zero external deps beyond the SDK)
- 500 ms throttle between requests (2 req/s)
- SSL: `rejectUnauthorized: false` - the CBOSA chain is sometimes incomplete on some
  machines; public rulings, no PII, MITM risk negligible against the benefit.
  See: LDH issue #167.

## Build + run

```bash
npm install
npm run build
node dist/index.js   # starts the server on stdio
```

## Wiring into Patron

In `patron/backend/mcp-servers.json` (alongside `mcp-saos` and `mcp-eu-sparql`):

```json
{
  "name": "nsa",
  "transport": "stdio",
  "command": "node",
  "args": ["C:/Users/<YOUR-USERNAME>/mcp-nsa/dist/index.js"],
  "enabled": true
}
```

## Smoke test

```bash
echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"s","version":"0"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search","arguments":{"query":"RODO art 6"}}}' \
  | node dist/index.js
```

Should return ~1500 hits + the top 5 with Polish NSA/WSA case numbers + CBOSA URLs
+ structuredContent.citations.

## Lineage

Implementation rewritten in TypeScript on the basis of the HTTP/HTML contract from
[`legal-data-hunter/sources/PL/NSA`](https://github.com/worldwidelaw/legal-sources)
(Python + BeautifulSoup, MIT). It does not import the source code - it reproduces the
query pattern and HTML parsing.

## License

MIT.

## Part of MateMatic

This connector queries its source live. It is one of the Polish and EU source connectors bundled in [PATRON](https://github.com/matematicsolutions/patron) and works with any MCP client.

- Poland, one server for all sources: [prawo-pl-mcp](https://github.com/matematicsolutions/prawo-pl-mcp) · each source on its own: [mcp-saos](https://github.com/matematicsolutions/mcp-saos) · **mcp-nsa** (this repo) · [mcp-isap](https://github.com/matematicsolutions/mcp-isap) · [mcp-krs](https://github.com/matematicsolutions/mcp-krs) · [mcp-eureka](https://github.com/matematicsolutions/mcp-eureka) · [kio-orzeczenia-mcp](https://github.com/matematicsolutions/kio-orzeczenia-mcp)
- European Union: [mcp-eu-sparql](https://github.com/matematicsolutions/mcp-eu-sparql) (live) · [mcp-eu-compliance](https://github.com/matematicsolutions/mcp-eu-compliance) (offline corpus)
- A prepared corpus of Polish and EU law with a citation graph: [Repertorium](https://github.com/matematicsolutions/repertorium)

`mcp-saos`, `mcp-nsa`, `mcp-isap`, `mcp-krs` and `mcp-eu-sparql` share one `structuredContent.citations`
contract: each tool returns an array of `{title, url, snippet?, ...metadata}`
that legal agents can render directly in their citation panel.

See [matematicsolutions/.github](https://github.com/matematicsolutions)
for the full org profile.

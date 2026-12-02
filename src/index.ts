#!/usr/bin/env node
// MCP server - Polish administrative court rulings (NSA + WSA) via CBOSA
// (Centralna Baza Orzeczen Sadow Administracyjnych, orzeczenia.nsa.gov.pl).
//
// Zamyka luke SAOS, ktory nie indeksuje sadow administracyjnych. To tu zyje
// merytoryczne orzecznictwo RODO/UODO/podatkowe/celne/administracji publicznej.
//
// Stack: Node 18+, stdio, @modelcontextprotocol/sdk, fetch + regex HTML parser.
//
// Tooly:
//   - search        - po slowach/sygnaturze/dacie/sadzie
//   - get_judgment  - po dokumentowym ID CBOSA (heks 10 znakow)
//   - search_by_case - skrot: szukaj po sygnaturze (np. "III OSK 1377/23")
//
// structuredContent.citations w kazdej zwrotce - Patron czyta automatycznie.
//
// UWAGA SSL: CBOSA wystawia certyfikat ktorego chain nie jest w defaultowym
// trust store na niektorych maszynach. Wlaczamy globalny dispatcher z
// rejectUnauthorized: false TYLKO dla domeny orzeczenia.nsa.gov.pl - publiczne
// orzeczenia, nie ma transferu PII, ryzyko MITM zanedbywalne wzgledem korzysci.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
    CallToolRequestSchema,
    ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import https from "https";
import http from "http";

// ---------------------------------------------------------------------------
// HTTP client (z opcjonalnym wylaczeniem weryfikacji SSL dla CBOSA)
// ---------------------------------------------------------------------------

// CBOSA_BASE_URL nadpisuje zrodlo (testy E2E na lokalnej atrapie CBOSA; jak SAOS_BASE_URL
// w mcp-saos). Atrapa chodzi po http, wiec transport wybieramy po protokole.
const BASE_URL = (process.env.CBOSA_BASE_URL ?? "https://orzeczenia.nsa.gov.pl").replace(/\/+$/, "");
const IS_HTTPS = BASE_URL.startsWith("https:");
const HTTP_TIMEOUT_MS = 30000;
const DEFAULT_USER_AGENT =
    "Mozilla/5.0 (compatible; mcp-nsa/1.5; +https://github.com/pwasniowski/mcp-nsa)";

// Custom Agent z wylaczona weryfikacja SSL - tylko dla CBOSA (publiczne dane).
const insecureAgent = new https.Agent({ rejectUnauthorized: false });

/** Blad HTTP z kodem statusu - klasyfikacja bledu idzie po `status`, nie po tresci komunikatu. */
class CbosaHttpError extends Error {
    readonly status: number;
    constructor(status: number, message: string) {
        super(message);
        this.name = "CbosaHttpError";
        this.status = status;
    }
}

interface HttpResponse {
    body: string;
    /** Ciasteczka z Set-Cookie - CBOSA trzyma wynik wyszukiwania w sesji;
     *  paginacja (GET /cbo/find?p=N) wymaga odeslania tych cookies. */
    cookies: string[];
}

async function httpRequest(args: {
    path: string;
    method?: "GET" | "POST";
    formData?: Record<string, string>;
    cookies?: string[];
}): Promise<HttpResponse> {
    const { path, method = "GET", formData, cookies } = args;
    const url = `${BASE_URL}${path}`;

    return new Promise<HttpResponse>((resolve, reject) => {
        const isPost = method === "POST";
        const body = isPost && formData
            ? new URLSearchParams(formData).toString()
            : undefined;
        const headers: Record<string, string> = {
            "User-Agent": DEFAULT_USER_AGENT,
            "Accept-Language": "pl-PL,pl;q=0.9,en;q=0.5",
            Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        };
        if (isPost) {
            headers["Content-Type"] = "application/x-www-form-urlencoded";
            headers["Content-Length"] = String(Buffer.byteLength(body ?? ""));
        }
        if (cookies && cookies.length > 0) {
            headers["Cookie"] = cookies.join("; ");
        }

        const req = (IS_HTTPS ? https : http).request(
            url,
            {
                method,
                headers,
                ...(IS_HTTPS && { agent: insecureAgent }),
                timeout: HTTP_TIMEOUT_MS,
            },
            (res) => {
                const setCookies = (res.headers["set-cookie"] ?? []).map(
                    (c) => c.split(";")[0],
                );
                if (
                    res.statusCode &&
                    res.statusCode >= 300 &&
                    res.statusCode < 400 &&
                    res.headers.location
                ) {
                    // Sledzimy redirect raz - CBOSA czasem wraca 302 na search
                    httpRequest({
                        path: res.headers.location.startsWith("http")
                            ? res.headers.location.replace(BASE_URL, "")
                            : res.headers.location,
                        method,
                        formData,
                        cookies: [...(cookies ?? []), ...setCookies],
                    })
                        .then(resolve)
                        .catch(reject);
                    return;
                }
                if (!res.statusCode || res.statusCode >= 400) {
                    res.resume();
                    reject(
                        new CbosaHttpError(
                            res.statusCode ?? 0,
                            `HTTP ${res.statusCode} ${res.statusMessage} for ${url}`,
                        ),
                    );
                    return;
                }
                const chunks: Buffer[] = [];
                res.on("data", (c) => chunks.push(c));
                res.on("end", () =>
                    resolve({
                        body: Buffer.concat(chunks).toString("utf8"),
                        cookies: setCookies,
                    }),
                );
                res.on("error", reject);
            },
        );
        req.on("error", reject);
        req.on("timeout", () => {
            req.destroy(new Error(`HTTP timeout ${HTTP_TIMEOUT_MS}ms for ${url}`));
        });
        if (body) req.write(body);
        req.end();
    });
}

// ---------------------------------------------------------------------------
// Throttle - CBOSA grzecznie 2 req/s max
// ---------------------------------------------------------------------------

const MIN_INTERVAL_MS = 500;
let lastRequestAt = 0;
/** Zerwane polaczenie (CBOSA potrafi zamknac gniazdo bez odpowiedzi: "socket hang up"). */
export function bladSieciPrzejsciowy(err: unknown): boolean {
    if (err instanceof CbosaHttpError) return false;
    const e = err as { code?: string; message?: string };
    return (
        ["ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "EAI_AGAIN"].includes(e?.code ?? "") ||
        /socket hang up|HTTP timeout|network socket disconnected/i.test(e?.message ?? "")
    );
}

const PONOWIENIA_MS = [1000, 2500];
async function throttled<T>(fn: () => Promise<T>): Promise<T> {
    for (let proba = 0; ; proba++) {
        const wait = Math.max(0, MIN_INTERVAL_MS - (Date.now() - lastRequestAt));
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        lastRequestAt = Date.now();
        try {
            return await fn();
        } catch (err) {
            // 1.5.1: jedna-dwie ponowne proby na zerwanym polaczeniu (zgloszone na zywo z PL:
            // "socket hang up"). Bledy HTTP (4xx/5xx) nie sa ponawiane.
            if (proba >= PONOWIENIA_MS.length || !bladSieciPrzejsciowy(err)) throw err;
            await new Promise((r) => setTimeout(r, PONOWIENIA_MS[proba]));
        }
    }
}

// ---------------------------------------------------------------------------
// HTML parsing helpers (port z legal-data-hunter/sources/PL/NSA/bootstrap.py)
// ---------------------------------------------------------------------------

function decodeHtmlEntities(s: string): string {
    return s
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&aacute;/g, "ą")
        .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(parseInt(n, 10)))
        .replace(/&#x([0-9a-fA-F]+);/g, (_m, n) =>
            String.fromCharCode(parseInt(n, 16)),
        )
        .replace(/&nbsp;/g, " ");
}

function stripHtml(s: string): string {
    return decodeHtmlEntities(s.replace(/<[^>]+>/g, " "))
        .replace(/\s+/g, " ")
        .trim();
}

export function extractDocIds(html: string): string[] {
    const re = /href="\/doc\/([A-Z0-9]+)"/g;
    const seen = new Set<string>();
    const out: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) {
        if (!seen.has(m[1])) {
            seen.add(m[1]);
            out.push(m[1]);
        }
    }
    return out;
}

export function extractTotalResults(html: string): number {
    const m = html.match(/Znaleziono\s+(\d+)\s+orzecze[nń]/);
    return m ? parseInt(m[1], 10) : 0;
}

// ---------------------------------------------------------------------------
// Lista wynikow CBOSA (strona /cbo/search, /cbo/find)
//
// Kazda pozycja to <table id="tab_..." class="info-list"> z:
//   - linkiem 12pt "<sygnatura> - <Rodzaj> <NSA|WSA w X> z <YYYY-MM-DD>",
//   - komorka 10pt z FRAGMENTEM tresci wokol trafienia (<span class="highlight">),
//   - opcjonalnie <span class="powiazane"> z linkami do orzeczen powiazanych
//     (to NIE sa trafienia - np. wyrok WSA, od ktorego szla skarga kasacyjna).
// Do 1.4.x konektor bral wszystkie linki /doc/ jak leci (wlacznie z powiazanymi)
// i wyrzucal fragment z listy, a "Fragment" w wyniku byl poczatkiem sentencji -
// czyli skladem orzekajacym, bezuzytecznym do oceny trafnosci.
// ---------------------------------------------------------------------------

export interface ListEntry {
    doc_id: string;
    title?: string;
    case_number?: string;
    decision_type?: string;
    court?: string;
    judgment_date?: string;
    /** Fragment tresci wokol trafienia - tak, jak go podaje CBOSA na liscie. */
    snippet?: string;
    /** doc_id orzeczen powiazanych (NIE sa trafieniami). */
    related?: string[];
}

/** Rozwija skrot sadu z tytulu CBOSA ("NSA", "WSA w Gdańsku") do pelnej nazwy. */
export function expandCourt(short: string): string {
    const s = short.trim();
    if (s === "NSA") return "Naczelny Sąd Administracyjny";
    const m = s.match(/^WSA\s+(.+)$/);
    if (m) return `Wojewódzki Sąd Administracyjny ${m[1]}`;
    return s;
}

/** "I SA/Gd 441/26 - Wyrok WSA w Gdańsku z 2026-07-07" -> czesci. */
export function parseListTitle(title: string): Omit<ListEntry, "doc_id"> {
    const out: Omit<ListEntry, "doc_id"> = { title };
    const m = title.match(/^(.+?)\s+-\s+(.+?)\s+(NSA|WSA\s+w[e]?\s+.+?)\s+z\s+(\d{4}-\d{2}-\d{2})\s*$/);
    if (m) {
        out.case_number = m[1].trim();
        out.decision_type = m[2].trim();
        out.court = expandCourt(m[3]);
        out.judgment_date = m[4];
    } else {
        const cm = title.match(/^(.+?)\s+-\s+/);
        if (cm) out.case_number = cm[1].trim();
        const dm = title.match(/(\d{4}-\d{2}-\d{2})/);
        if (dm) out.judgment_date = dm[1];
    }
    return out;
}

export function parseSearchList(html: string): ListEntry[] {
    const out: ListEntry[] = [];
    const seen = new Set<string>();
    const blocks = html.split(/<table\s+id="tab_/i).slice(1);
    for (const raw of blocks) {
        const block = raw.split(/<\/table>/i)[0];
        const main = block.match(/<a href="\/doc\/([A-Z0-9]+)"[^>]*>([\s\S]*?)<\/a>/);
        if (!main || seen.has(main[1])) continue;
        seen.add(main[1]);
        const title = stripHtml(main[2]);
        const entry: ListEntry = { doc_id: main[1], ...parseListTitle(title) };
        const sn = block.match(/font-size:\s*10pt[^>]*>([\s\S]*?)<\/td>/i);
        if (sn) {
            const t = stripHtml(sn[1]);
            if (t) entry.snippet = t;
        }
        const pow = block.match(/<span class="powiazane">([\s\S]*?)<\/span>/i);
        if (pow) {
            const rel = extractDocIds(pow[1]);
            if (rel.length) entry.related = rel;
        }
        out.push(entry);
    }
    // Fallback na nieznany uklad listy: same id (jak do 1.4.x), zeby nie zgubic trafien.
    if (out.length === 0) {
        for (const id of extractDocIds(html)) out.push({ doc_id: id });
    }
    return out;
}

/** Warunki wyszukiwania, ktore CBOSA SAMA wypisuje nad lista ("Szukane słowa[podatek]").
 *  Pozwala sprawdzic, ktore filtry serwer naprawde zastosowal. */
export function extractConditions(html: string): string[] {
    const out: string[] = [];
    const re = /<span class="war_warunek">([\s\S]*?)<\/span>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) {
        const t = stripHtml(m[1]);
        if (t) out.push(t);
    }
    return out;
}

// ---------------------------------------------------------------------------
// Strona orzeczenia (/doc/<id>)
// ---------------------------------------------------------------------------

export interface SectionHit {
    key: string;
    label: string;
    /** pozycja (znak) poczatku sekcji w `text` */
    index: number;
    length: number;
}

/** Klucze sekcji tekstowych CBOSA (div.lista-label w komorce *-uzasadnienie). */
const SECTION_LABELS: Record<string, string> = {
    "Tezy": "tezy",
    "Sentencja": "sentencja",
    "Uzasadnienie": "uzasadnienie",
    "Zdanie odrębne": "zdanie_odrebne",
};
export const TEXT_SECTION_KEYS = ["tezy", "sentencja", "uzasadnienie", "zdanie_odrebne"] as const;

function slugSection(label: string): string {
    return (
        SECTION_LABELS[label] ??
        label
            .toLowerCase()
            .normalize("NFD")
            .replace(/[̀-ͯ]/g, "")
            .replace(/ł/g, "l")
            .replace(/[^a-z0-9]+/g, "_")
            .replace(/^_|_$/g, "")
    );
}

interface JudgmentDetail {
    doc_id: string;
    title?: string;
    case_number?: string;
    court?: string;
    judgment_date?: string;
    decision_type?: string;
    final?: boolean;
    judges?: string[];
    keywords?: string[];
    symbols?: string[];
    organ?: string;
    result?: string;
    legal_bases?: string;
    /** Sentencja/tezy/uzasadnienie zlozone w jeden tekst z naglowkami sekcji. */
    text?: string;
    sections?: SectionHit[];
}

/** Zawartosc komorki info-list-value po etykiecie z lewej kolumny (do konca komorki). */
function fieldHtml(html: string, label: string): string | undefined {
    const esc = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = html.match(
        new RegExp(
            `<td class="lista-label">${esc}</td>[\\s\\S]*?<td class="info-list-value">([\\s\\S]*?)</td>\\s*</tr>`,
        ),
    );
    return m ? m[1] : undefined;
}

/** Wartosci rozdzielone <br/> (Hasla tematyczne, Symbol z opisem, Sedziowie). */
function fieldList(html: string, label: string): string[] | undefined {
    const raw = fieldHtml(html, label);
    if (raw === undefined) return undefined;
    const vals = raw
        .split(/<br\s*\/?>/i)
        .map((s) => stripHtml(s))
        .filter(Boolean);
    return vals.length ? vals : undefined;
}

export function parseJudgmentHtml(html: string, doc_id: string): JudgmentDetail {
    const data: JudgmentDetail = { doc_id };

    const titleMatch = html.match(/<TITLE>([^<]+)<\/TITLE>/i);
    if (titleMatch) {
        data.title = decodeHtmlEntities(titleMatch[1].trim());
    }

    // Naglowek: "II FSK 2870/18 - Wyrok NSA" (span.war_header).
    const header = html.match(/<span class="war_header">([^<]+)<\/span>/);
    const headerText = header ? decodeHtmlEntities(header[1].trim()) : undefined;

    // Sygnatura: dwa formaty:
    //   NSA: "III FSK 24/25 - Postanowienie NSA z 2026-02-19"
    //   WSA: "I SA/Gl 659/22 - Wyrok WSA w Gliwicach z 2024-09-23"
    for (const src of [data.title, headerText]) {
        if (!src || data.case_number) continue;
        let cm = src.match(/^([IVX]+\s+[A-Z]+\s+\d+\/\d+)/);
        if (!cm) cm = src.match(/^([IVX]+\s+[A-Z]+\/[A-Za-z]+\s+\d+\/\d+)/);
        if (!cm) cm = src.match(/^(.+?)\s+-\s+/);
        if (cm) data.case_number = cm[1].trim();
    }

    // Sad
    const courtMatch = html.match(
        /<td class="lista-label">Sąd<\/td>[\s\S]*?<td class="info-list-value">\s*(Naczelny Sąd Administracyjny|Wojewódzki Sąd Administracyjny[^<]*)/,
    );
    if (courtMatch) {
        data.court = decodeHtmlEntities(courtMatch[1].trim());
    }

    // Data orzeczenia (+ "orzeczenie prawomocne" w tej samej komorce)
    const dateMatch = html.match(
        />Data orzeczenia<\/[^>]+>[\s\S]*?<td[^>]*>(\d{4}-\d{2}-\d{2})/i,
    );
    if (dateMatch) {
        data.judgment_date = dateMatch[1];
        const after = html.slice(dateMatch.index ?? 0, (dateMatch.index ?? 0) + 800);
        if (/orzeczenie nieprawomocne/i.test(after)) data.final = false;
        else if (/orzeczenie prawomocne/i.test(after)) data.final = true;
    }

    // Rodzaj orzeczenia: z naglowka "<sygn> - Wyrok NSA" -> "Wyrok".
    if (headerText) {
        const tm = headerText.match(/\s-\s+(.+?)\s+(?:NSA|WSA\b.*)$/);
        data.decision_type = tm ? tm[1].trim() : headerText;
    }

    data.judges = fieldList(html, "Sędziowie");
    // Hasla tematyczne / Symbol z opisem: wartosci rozdzielone <br/> (do 1.4.x brany byl tylko
    // tekst do pierwszego "<", wiec z kilku hasel zostawalo pierwsze, a symbole w ogole pomijane).
    data.keywords = fieldList(html, "Hasła tematyczne");
    data.symbols = fieldList(html, "Symbol z opisem");
    const organ = fieldHtml(html, "Skarżony organ");
    if (organ !== undefined) data.organ = stripHtml(organ).replace(/~/g, " / ") || undefined;
    const wynik = fieldHtml(html, "Treść wyniku");
    if (wynik !== undefined) data.result = stripHtml(wynik) || undefined;
    // Powolane przepisy zaczynaja sie od linku <a> - stary regex [^<]+ dawal pusty string.
    const lb = fieldList(html, "Powołane przepisy");
    if (lb) data.legal_bases = lb.join("; ");
    for (const k of ["judges", "keywords", "symbols"] as const) {
        if (!data[k]) delete data[k];
    }

    // Sekcje tekstowe: <div class="lista-label">Tezy|Sentencja|Uzasadnienie|Zdanie odrębne</div>
    // <span class="info-list-value-uzasadnienie"> ... </span></td>. Czytamy do konca komorki,
    // nie do pierwszego </span> (zagniezdzony span ucinalby tresc).
    const re = /<div class="lista-label">([^<]+)<\/div>\s*<span class="info-list-value-uzasadnienie">([\s\S]*?)<\/td>/g;
    const parts: string[] = [];
    const sections: SectionHit[] = [];
    let pos = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) {
        const label = decodeHtmlEntities(m[1].trim());
        const body = stripHtml(m[2].replace(/<\/span>\s*$/i, "").replace(/<\/?p[^>]*>/gi, "\n"));
        if (!body) continue;
        const chunk = `--- ${label.toUpperCase()} ---\n${body}`;
        if (parts.length) pos += 2; // separator "\n\n"
        sections.push({ key: slugSection(label), label, index: pos, length: chunk.length });
        parts.push(chunk);
        pos += chunk.length;
    }
    if (parts.length > 0) {
        data.text = parts.join("\n\n");
        data.sections = sections;
    }

    return data;
}

/** Tekst danej sekcji (bez naglowka "--- X ---"). */
export function sectionText(d: JudgmentDetail, key: string): string | undefined {
    const s = d.sections?.find((x) => x.key === key);
    if (!s || !d.text) return undefined;
    return d.text.slice(s.index, s.index + s.length).replace(/^--- [^\n]* ---\n/, "");
}

/**
 * Krotki opis PRZEDMIOTU sprawy z sentencji - z pominieciem skladu orzekajacego.
 * Sentencja CBOSA zaczyna sie od "<Sad> w skladzie: Przewodniczacy ... po rozpoznaniu ...
 * sprawy ze skargi ... w przedmiocie <X>" - przydatne jest dopiero od "sprawy"/"w przedmiocie".
 */
export function subjectSnippet(d: JudgmentDetail, max = 300): string | undefined {
    const sent = sectionText(d, "sentencja");
    if (!sent) return undefined;
    const flat = sent.replace(/\s+/g, " ").trim();
    const m = flat.match(/(?:spraw[yi]\s+ze?\s+(?:skarg|wniosk|sprzeciw)|w przedmiocie|w sprawie ze skarg)/i);
    const from = m && m.index !== undefined ? m.index : -1;
    if (from < 0) return undefined;
    const t = flat.slice(from, from + max);
    return flat.length > from + max ? `${t}...` : t;
}

// ---------------------------------------------------------------------------
// Listy sadow - dla pola "sad" w form data
// ---------------------------------------------------------------------------

const COURT_OPTIONS = [
    "Naczelny Sąd Administracyjny",
    "Wojewódzki Sąd Administracyjny w Białymstoku",
    "Wojewódzki Sąd Administracyjny w Bydgoszczy",
    "Wojewódzki Sąd Administracyjny w Gdańsku",
    "Wojewódzki Sąd Administracyjny w Gliwicach",
    "Wojewódzki Sąd Administracyjny w Gorzowie Wielkopolskim",
    "Wojewódzki Sąd Administracyjny w Kielcach",
    "Wojewódzki Sąd Administracyjny w Krakowie",
    "Wojewódzki Sąd Administracyjny w Lublinie",
    "Wojewódzki Sąd Administracyjny w Łodzi",
    "Wojewódzki Sąd Administracyjny w Olsztynie",
    "Wojewódzki Sąd Administracyjny w Opolu",
    "Wojewódzki Sąd Administracyjny w Poznaniu",
    "Wojewódzki Sąd Administracyjny w Rzeszowie",
    "Wojewódzki Sąd Administracyjny w Szczecinie",
    "Wojewódzki Sąd Administracyjny w Warszawie",
    "Wojewódzki Sąd Administracyjny we Wrocławiu",
];

// ---------------------------------------------------------------------------
// Search + fetch wrappers
// ---------------------------------------------------------------------------

/** Rodzaje orzeczen w select "rodzaj" formularza CBOSA (wartosci tekstowe). */
export const JUDGMENT_TYPES = ["Wyrok", "Postanowienie", "Uchwała"] as const;

export interface SearchParams {
    query?: string;
    caseNumber?: string;
    court?: string;
    dateFrom?: string;
    dateTo?: string;
    pageNumber?: number;
    symbol?: string;
    keywords?: string;
    organ?: string;
    judgmentType?: string;
}

/** Formularz POST /cbo/search. Eksportowane do testow ksztaltu zadania. */
export function buildSearchForm(params: SearchParams): Record<string, string> {
    // Nazwy pol ZWERYFIKOWANE live 2026-07-08 przeciw formularzowi /cbo/query:
    // daty to `odDaty`/`doDaty` (nie `dataOd`/`dataDo` - tamte byly cichym no-opem),
    // selecty przyjmuja wartosci tekstowe ("dowolny" / pelna nazwa sadu), nie indeksy.
    // CBOSA renderuje stale 10 wynikow na strone (parametr rozmiaru strony nie istnieje).
    // `wszystkieSlowa` = WSZYSTKIE slowa musza wystapic (AND, z odmiana) - dlugie zapytanie
    // naturalnym jezykiem prawie zawsze daje 0; patrz relaxedQueries().
    const formData: Record<string, string> = {
        wszystkieSlowa: params.query ?? "",
        wystepowanie: "gdziekolwiek",
        odmiana: "on",
        sygnatura: params.caseNumber ?? "",
        sad: params.court ?? "dowolny",
        rodzaj: params.judgmentType ?? "dowolny",
        symbole: params.symbol ?? "",
        odDaty: params.dateFrom ?? "",
        doDaty: params.dateTo ?? "",
        sedziowie: "",
        funkcja: "",
        submit: "Szukaj",
    };
    // Pola dodane w 1.5.0 wysylamy TYLKO gdy uzytkownik je poda: pusta wartosc w nieznanym
    // selekcie potrafi zarejestrowac warunek, ktory zawsze daje 0 (jak `sad=0`, CHANGELOG 1.2).
    if (params.keywords) formData.hasla = params.keywords;
    if (params.organ) formData.rodzajOrganu = params.organ;
    return formData;
}

/** Normalizuje date do YYYY-MM-DD (format formularza CBOSA). null = nieczytelna. */
export function normalizeDate(v: string, end = false): string | null {
    const s = v.trim();
    let m = s.match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})$/);
    if (m) return ymd(m[1], m[2], m[3]);
    m = s.match(/^(\d{1,2})[-./](\d{1,2})[-./](\d{4})$/);
    if (m) return ymd(m[3], m[2], m[1]);
    m = s.match(/^(\d{4})[-./](\d{1,2})$/);
    if (m) {
        const last = new Date(Date.UTC(+m[1], +m[2], 0)).getUTCDate();
        return ymd(m[1], m[2], end ? String(last) : "1");
    }
    m = s.match(/^(\d{4})$/);
    if (m) return end ? `${m[1]}-12-31` : `${m[1]}-01-01`;
    return null;
}
function ymd(y: string, mo: string, d: string): string | null {
    const mm = +mo, dd = +d;
    if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
    return `${y}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
}

// Slowa, ktore w polu "wszystkie slowa" tylko zawezaja (AND) albo nie sa indeksowane.
const STOPWORDS = new Set(
    (
        "a aby albo ale ani az bez bo by byc być co czy dla do gdy gdzie i ich jak jaki jakie jako " +
        "je jest jego jej jesli jeśli jezeli jeżeli juz już ktora która ktore które ktory który " +
        "ktorych których kiedy lub ma miedzy między moze może na nad nie niz niż o od oraz po pod " +
        "przed przez przy sie się sa są ta tak te tego tej ten to tu tym u w we wobec wraz z za ze " +
        "ze że czyli tylko takze także np art ust pkt lit zm dz u r " +
        // wypelniacze typowe dla pytan o orzecznictwo - nie wystepuja w tresci orzeczen jako temat
        "wyrok wyroki orzeczenie orzeczenia orzecznictwo nsa wsa sad sąd sady sądy dotyczacy dotyczący " +
        "dotyczace dotyczące dotyczy kwestia kwestii temat"
    ).split(/\s+/),
);

/**
 * Kolejne, coraz luzniejsze wersje zapytania - na wypadek 0 wynikow. CBOSA wymaga
 * wystapienia WSZYSTKICH slow, wiec 8-wyrazowe pytanie z "w", "na", "art." itd.
 * prawie nigdy nic nie znajduje (zgloszenie: dlugie zapytanie 0, krotkie 7710).
 *   1. bez interpunkcji, cudzyslowow i slow nieznaczacych,
 *   2. 4 pierwsze slowa znaczace (rdzen pytania zwykle stoi na poczatku),
 *   3. 2 pierwsze slowa znaczace.
 */
export function relaxedQueries(query: string): string[] {
    const original = query.trim().replace(/\s+/g, " ");
    const words = original
        .replace(/["'„”“«»()[\]{};:,!?]/g, " ")
        .split(/\s+/)
        .map((w) => w.replace(/^[.\-/]+|[.\-/]+$/g, ""))
        .filter(Boolean);
    const significant = words.filter((w) => !STOPWORDS.has(w.toLowerCase()) && (w.length > 2 || /\d/.test(w)));
    const cands = [significant.join(" ")];
    if (significant.length > 4) cands.push(significant.slice(0, 4).join(" "));
    if (significant.length > 2) cands.push(significant.slice(0, 2).join(" "));
    const out: string[] = [];
    for (const c of cands) {
        if (c && c.toLowerCase() !== original.toLowerCase() && !out.includes(c)) out.push(c);
    }
    return out;
}

interface SearchPage {
    entries: ListEntry[];
    total: number;
    conditions: string[];
}

async function nsaSearch(params: SearchParams, zrodla?: string[]): Promise<SearchPage> {
    const formData = buildSearchForm(params);
    // POST rejestruje zapytanie w sesji CBOSA i zwraca strone 1 wynikow.
    zrodla?.push(`${BASE_URL}/cbo/search`);
    const first = await throttled(() =>
        httpRequest({ path: "/cbo/search", method: "POST", formData }),
    );
    const page = Math.max(1, params.pageNumber ?? 1);
    let html = first.body;
    if (page > 1) {
        // Kolejne strony: GET /cbo/find?p=N z cookies sesji z POST-a.
        zrodla?.push(`${BASE_URL}/cbo/find?p=${page}`);
        const next = await throttled(() =>
            httpRequest({ path: `/cbo/find?p=${page}`, cookies: first.cookies }),
        );
        html = next.body;
    }
    const ids = extractDocIds(html);
    // Strona bez linkow /doc/ jest "zerem wynikow" TYLKO z komunikatem CBOSA (zmierzone na zywo
    // 2026-10-13: "Nie znaleziono orzeczeń spełniających podany warunek!"). Inna strona 200
    // (ban, captcha, zmiana ukladu) to awaria zrodla, nie "Brak wynikow".
    if (ids.length === 0 && !PRAWDZIWE_ZERO.test(html) && !ZNALEZIONO.test(html)) {
        throw new CbosaKsztaltBlad(
            `CBOSA oddala strone bez wynikow i bez komunikatu o braku wynikow ` +
                `(${first.body.length} B) - prawdopodobnie blokada, captcha albo zmiana ukladu.`,
        );
    }
    const entries = ids.length ? parseSearchList(html) : [];
    return { entries, total: extractTotalResults(html), conditions: extractConditions(html) };
}

const PRAWDZIWE_ZERO = /Nie znaleziono orzecze[nń]/i;
const ZNALEZIONO = /Znaleziono\s+\d+\s+orzecze[nń]/;

/** Odpowiedz 200, ktora nie jest ani wynikiem, ani uczciwym zerem - kod `upstream_shape`. */
class CbosaKsztaltBlad extends Error {
    constructor(message: string) {
        super(message);
        this.name = "CbosaKsztaltBlad";
    }
}

async function nsaGetJudgment(doc_id: string, zrodla?: string[]): Promise<JudgmentDetail> {
    const safeId = doc_id.replace(/[^A-Z0-9]/g, "");
    zrodla?.push(`${BASE_URL}/doc/${safeId}`);
    const res = await throttled(() =>
        httpRequest({ path: `/doc/${safeId}` }),
    );
    return parseJudgmentHtml(res.body, safeId);
}

// ---------------------------------------------------------------------------
// Citation builders
// ---------------------------------------------------------------------------

interface NsaCitation {
    title: string;
    url: string;
    snippet?: string;
    case_number?: string;
    court?: string;
    judgment_date?: string;
    decision_type?: string;
    keywords?: string[];
    symbols?: string[];
    organ?: string;
    has_reasons?: boolean;
    detail_fetched?: boolean;
    doc_id: string;
}

/** Krotki tekst do oceny trafnosci: teza > przedmiot z sentencji > fragment z listy CBOSA. */
function relevanceSnippet(d: JudgmentDetail | undefined, e: ListEntry | undefined): string | undefined {
    const teza = d ? sectionText(d, "tezy") : undefined;
    if (teza) return clip(teza, 300);
    const subj = d ? subjectSnippet(d) : undefined;
    if (subj) return subj;
    return e?.snippet ? clip(e.snippet, 300) : undefined;
}

function clip(t: string, n: number): string {
    const f = t.replace(/\s+/g, " ").trim();
    return f.length > n ? `${f.slice(0, n)}...` : f;
}

function buildDetailCitation(d: JudgmentDetail, e?: ListEntry): NsaCitation {
    const title =
        [d.case_number, d.court].filter(Boolean).join(" - ") ||
        d.title ||
        `CBOSA #${d.doc_id}`;
    const snippet = relevanceSnippet(d, e);
    return {
        title,
        url: `${BASE_URL}/doc/${d.doc_id}`,
        ...(snippet && { snippet }),
        ...(d.case_number && { case_number: d.case_number }),
        ...(d.court && { court: d.court }),
        ...(d.judgment_date && { judgment_date: d.judgment_date }),
        ...(d.decision_type && { decision_type: d.decision_type }),
        ...(d.keywords && { keywords: d.keywords }),
        ...(d.symbols && { symbols: d.symbols }),
        ...(d.organ && { organ: d.organ }),
        ...(d.sections && { has_reasons: d.sections.some((x) => x.key === "uzasadnienie") }),
        detail_fetched: true,
        doc_id: d.doc_id,
    };
}

function buildListCitation(e: ListEntry): NsaCitation {
    return {
        title: [e.case_number, e.court].filter(Boolean).join(" - ") || e.title || `CBOSA #${e.doc_id}`,
        url: `${BASE_URL}/doc/${e.doc_id}`,
        ...(e.snippet && { snippet: clip(e.snippet, 300) }),
        ...(e.case_number && { case_number: e.case_number }),
        ...(e.court && { court: e.court }),
        ...(e.judgment_date && { judgment_date: e.judgment_date }),
        ...(e.decision_type && { decision_type: e.decision_type }),
        detail_fetched: false,
        doc_id: e.doc_id,
    };
}

// ---------------------------------------------------------------------------
// Provenance w kazdym udanym wyniku (wzorzec soba-labs/krs-mcp #1, `src/tools/common.ts:38-51`):
// zrodlo, czas pobrania, czas wytworzenia (jawne null - CBOSA go nie podaje, nie zgadujemy)
// i co zrobil konektor. Pod warunki ponownego wykorzystania informacji sektora publicznego.
// ---------------------------------------------------------------------------

function provenance(zrodla: string[], processing: string) {
    return {
        source: zrodla.length === 1 ? zrodla[0] : zrodla,
        retrieved_at: new Date().toISOString(),
        source_produced_at: null,
        processing,
    };
}

const PROCESSING_SEARCH =
    "Konektor wyslal formularz wyszukiwania CBOSA (przy 0 wynikow ponowil go ze zlagodzonym " +
    "zapytaniem i to zaznaczyl), wyciagnal z HTML liste trafien (sygnatura, rodzaj, sad, data, " +
    "fragment CBOSA) i liczbe trafien, a dla pierwszych 5 pobral strony orzeczen i wyciagnal " +
    "metadane (hasla, symbole, organ, wynik) oraz teze lub przedmiot sprawy z sentencji bez " +
    "zmian merytorycznych (usuniete znaczniki HTML, fragmenty obciete do 300 znakow).";
const PROCESSING_JUDGMENT =
    "Konektor pobral strone orzeczenia CBOSA i wyciagnal z HTML metadane oraz sekcje (tezy, " +
    "sentencja, uzasadnienie, zdanie odrebne) bez zmian merytorycznych; usunal znaczniki HTML " +
    "i zwrocil wskazany fragment tekstu (section/offset/maxChars).";

// ---------------------------------------------------------------------------
// Text formatters (czlowiekoczytelne dla LLM)
// ---------------------------------------------------------------------------

export interface Relaxation {
    original: string;
    used: string;
    attempts: { query: string; total: number }[];
}

function zeroHints(p: SearchParams): string {
    const h = [
        "\n\nBrak wynikow w bazie CBOSA dla podanych kryteriow.",
        "\nPodpowiedzi:",
        "\n- pole query to 'wszystkie slowa' (AND, z odmiana): KAZDE slowo musi wystapic w orzeczeniu." +
            " Uzyj 2-3 terminow (np. 'nalezyta starannosc VAT'), nie zdania.",
    ];
    if (p.dateFrom || p.dateTo) h.push("\n- sprawdz zakres dat (dateFrom/dateTo, YYYY-MM-DD) - sprobuj bez niego.");
    if (p.symbol || p.keywords || p.organ || p.judgmentType || p.court)
        h.push("\n- filtry symbol/keywords/organ/judgmentType/court zawezaja AND - zdejmij je po kolei.");
    h.push(
        "\n- zamiast dlugiego query uzyj filtra tematycznego: symbol (np. '6110' = podatek od towarow i uslug) albo keywords (haslo tematyczne CBOSA).",
        "\n- sady administracyjne (NSA + WSA) kontroluja decyzje administracji (podatki, cla, RODO, zezwolenia)." +
            " Dla orzecznictwa cywilnego/karnego/gospodarczego uzyj SAOS.",
    );
    return h.join("");
}

function formatSearchResults(args: {
    entries: ListEntry[];
    total: number;
    summary: string;
    detailed: Map<string, JudgmentDetail>;
    conditions: string[];
    relaxation?: Relaxation | null;
    params: SearchParams;
}): string {
    const lines: string[] = [args.summary];
    if (args.relaxation) {
        const r = args.relaxation;
        lines.push(
            "",
            `UWAGA: zapytanie "${r.original}" dalo 0 wynikow (CBOSA wymaga wystapienia WSZYSTKICH slow). ` +
                `Automatycznie zlagodzono je do "${r.used}" (${r.attempts.map((x) => `"${x.query}": ${x.total}`).join(", ")}). ` +
                "Ponizsze wyniki dotycza ZLAGODZONEGO zapytania - ocen ich trafnosc po haslach/symbolu/tezie.",
        );
    }
    if (args.conditions.length) lines.push(`Warunki zastosowane przez CBOSA: ${args.conditions.join(" ")}`);
    if (args.entries.length === 0) {
        return lines.join("\n") + zeroHints(args.params);
    }
    lines.push(
        `Znaleziono: ${args.total} orzeczen (strona ${args.params.pageNumber ?? 1}: ${args.entries.length} pozycji, ` +
            `szczegoly pobrane dla ${args.detailed.size}).`,
        "",
    );
    for (const e of args.entries) {
        const d = args.detailed.get(e.doc_id);
        const sig = d?.case_number ?? e.case_number ?? "brak_sygnatury";
        const court = d?.court ?? e.court ?? "?";
        const date = d?.judgment_date ?? e.judgment_date ?? "?";
        const dec = d?.decision_type ?? e.decision_type ?? "?";
        lines.push(`[${e.doc_id}] ${sig}`);
        lines.push(`  Data: ${date} | Typ: ${dec} | Sad: ${court}`);
        if (d?.symbols?.length) lines.push(`  Symbol: ${d.symbols.join("; ")}`);
        if (d?.keywords?.length) lines.push(`  Hasla tematyczne: ${d.keywords.join("; ")}`);
        if (d?.organ) lines.push(`  Organ: ${d.organ}`);
        if (d?.result) lines.push(`  Wynik: ${d.result}`);
        const teza = d ? sectionText(d, "tezy") : undefined;
        if (teza) lines.push(`  Teza: ${clip(teza, 300)}`);
        const subj = d ? subjectSnippet(d) : undefined;
        if (subj) lines.push(`  Przedmiot: ${subj}`);
        if (e.snippet) lines.push(`  Trafienie (CBOSA): ${clip(e.snippet, 300)}`);
        if (d?.sections) {
            lines.push(
                `  Sekcje: ${d.sections.map((x) => x.key).join(", ")}${d.sections.some((x) => x.key === "uzasadnienie") ? "" : " (bez uzasadnienia)"}`,
            );
        }
        if (!d) lines.push("  (metadane tylko z listy - hasla/symbol: get_judgment)");
        lines.push(`  Link: ${BASE_URL}/doc/${e.doc_id}`);
        lines.push("");
    }
    const page = args.params.pageNumber ?? 1;
    if (args.total > page * 10) {
        lines.push(
            `[Wiecej wynikow: ${args.total} lacznie. Nastepna strona: pageNumber=${page + 1}, albo zawez filtrami symbol/keywords/judgmentType/dateFrom.]`,
        );
    }
    return lines.join("\n");
}

// --- get_judgment: sekcje + offset (wzorzec mcp-eureka get_interpretation) ---

const TEXT_CHUNK_DEFAULT = 10000;
const TEXT_CHUNK_MAX = 50000;
export const JUDGMENT_SECTIONS = [...TEXT_SECTION_KEYS, "hasla"] as const;

export interface TextView {
    section?: string;
    offset?: number;
    maxChars?: number;
}

export interface ContentSlice {
    text: string;
    start: number;
    end: number;
    total: number;
    sectionUsed?: SectionHit;
    sectionMissing?: string;
    hasMore: boolean;
}

export function sliceJudgment(d: JudgmentDetail, view: TextView = {}): ContentSlice {
    const text = d.text ?? "";
    const total = text.length;
    const limit = Math.min(TEXT_CHUNK_MAX, Math.max(500, view.maxChars ?? TEXT_CHUNK_DEFAULT));
    let base = 0;
    let sectionUsed: SectionHit | undefined;
    let sectionMissing: string | undefined;
    if (view.section && view.section !== "hasla") {
        const hit = d.sections?.find((s) => s.key === view.section);
        if (hit) {
            base = hit.index;
            sectionUsed = hit;
        } else {
            sectionMissing = view.section;
        }
    }
    const start = Math.min(total, Math.max(0, base + (view.offset ?? 0)));
    const end = Math.min(total, start + limit);
    return { text: text.slice(start, end), start, end, total, sectionUsed, sectionMissing, hasMore: end < total };
}

function formatJudgment(d: JudgmentDetail, view: TextView = {}): { text: string; slice?: ContentSlice } {
    const lines = [
        "=== ORZECZENIE CBOSA (NSA / WSA) ===",
        "",
        `Sygnatura  : ${d.case_number ?? "?"}`,
        `Doc ID     : ${d.doc_id}`,
        `Sad        : ${d.court ?? "?"}`,
        `Data       : ${d.judgment_date ?? "?"}${d.final === true ? " (prawomocne)" : d.final === false ? " (nieprawomocne)" : ""}`,
        `Typ        : ${d.decision_type ?? "?"}`,
    ];
    if (d.judges?.length) lines.push(`Sklad      : ${d.judges.join(", ")}`);
    if (d.symbols?.length) lines.push(`Symbol     : ${d.symbols.join("; ")}`);
    if (d.keywords?.length) lines.push(`Hasla tem. : ${d.keywords.join("; ")}`);
    if (d.organ) lines.push(`Organ      : ${d.organ}`);
    if (d.result) lines.push(`Wynik      : ${d.result}`);
    if (d.legal_bases) {
        const full = view.section === "hasla";
        lines.push(`Przepisy   : ${full ? d.legal_bases : clip(d.legal_bases, 600)}`);
    }
    lines.push("", `URL        : ${BASE_URL}/doc/${d.doc_id}`);
    if (!d.text) return { text: lines.join("\n") };

    lines.push("", "--- Mapa dokumentu (znak poczatkowy sekcji, dlugosc) ---");
    for (const sec of d.sections ?? []) {
        lines.push(`  ${String(sec.index).padStart(7)}  [${sec.key}] ${sec.label} (${sec.length} zn.)`);
    }
    if (!d.sections?.some((x) => x.key === "uzasadnienie")) {
        lines.push("  (orzeczenie BEZ uzasadnienia w CBOSA)");
    }
    if (view.section === "hasla") {
        lines.push(
            "",
            `[section="hasla": tylko metadane. Tresc: get_judgment doc_id="${d.doc_id}" section="sentencja"|"uzasadnienie"|"tezy".]`,
        );
        return { text: lines.join("\n") };
    }
    const s = sliceJudgment(d, view);
    if (s.sectionMissing) {
        lines.push(
            "",
            `[uwaga] Brak sekcji '${s.sectionMissing}' w tym orzeczeniu - pokazuje od poczatku. Dostepne sekcje: mapa powyzej.`,
        );
    }
    const where = s.sectionUsed ? ` | sekcja: [${s.sectionUsed.key}]` : "";
    lines.push("", `--- Tresc: znaki ${s.start}-${s.end} z ${s.total} lacznie${where} ---`, s.text);
    if (s.hasMore) {
        const hasUz = d.sections?.some((x) => x.key === "uzasadnienie");
        lines.push(
            "",
            `[...] To FRAGMENT (${s.end - s.start} z ${s.total} znakow). Dalszy ciag: ` +
                `get_judgment doc_id="${d.doc_id}" offset=${s.end}.` +
                (hasUz && s.sectionUsed?.key !== "uzasadnienie"
                    ? ` Uzasadnienie: get_judgment doc_id="${d.doc_id}" section="uzasadnienie".`
                    : "") +
                ` Calosc: ${BASE_URL}/doc/${d.doc_id}`,
        );
    }
    return { text: lines.join("\n"), slice: s };
}

// ---------------------------------------------------------------------------
// Instructions (procedural orchestration)
// Pattern z dograh-hq/dograh v1.31.0 (BSD-2) via mcp-eu-compliance v0.2.0.
// ---------------------------------------------------------------------------

const INSTRUCTIONS = `Ten serwer MCP udostepnia orzecznictwo polskich sadow administracyjnych - NSA (Naczelny Sad Administracyjny) + 16 WSA (Wojewodzkie Sady Administracyjne) - przez baze CBOSA (orzeczenia.nsa.gov.pl). To gdzie zyje polskie orzecznictwo RODO/UODO, podatkowe, celne, kontrola decyzji administracji.

## Kolejnosc wywolan

### Szukanie po sygnaturze
1. \`search_by_case\` - po sygnaturze ('III OSK 1377/23' NSA, 'I SA/Gl 659/22' WSA). Najszybciej.

### Szerokie szukanie
2. \`search\` - po slowach kluczowych (query: 'RODO art 6', 'tajemnica skarbowa'), sadzie, zakresie dat (dateFrom/dateTo, YYYY-MM-DD). CBOSA zwraca 10 wynikow na strone - paginacja przez pageNumber. Dla top-5 pobierane sa metadane (symbol, hasla tematyczne, organ, wynik, teza/przedmiot sprawy).
   - query to 'wszystkie slowa' (AND) - podawaj 2-4 terminy, NIE zdanie. Przy 0 wynikow konektor sam ponawia ze zlagodzonym zapytaniem i pisze to w odpowiedzi (\`structuredContent.query_relaxation\`) - powiedz o tym uzytkownikowi.
   - Trafnosc tematu zawezaj filtrami: \`symbol\` (np. '6110' podatek od towarow i uslug, '6112' PIT, '6113' CIT), \`keywords\` (haslo tematyczne CBOSA, np. 'Podatek od towarów i usług'), \`organ\`, \`judgmentType\` (Wyrok/Postanowienie/Uchwała).
   - Linia "Warunki zastosowane przez CBOSA" pokazuje, co serwer CBOSA naprawde przyjal.
   - CBOSA sortuje wyniki po DACIE (najnowsze najpierw), NIE po trafnosci - pierwszy wynik nie musi byc najtrafniejszy. Oceniaj po symbolu/haslach/tezie, a temat zawezaj filtrami.

### Pelny tekst
3. \`get_judgment\` - po doc_id (10-znakowy hex z URL CBOSA). Zwraca metadane + mape sekcji + fragment tresci (domyslnie 10000 znakow). Argumentacja sadu jest w \`section="uzasadnienie"\`, teza w \`section="tezy"\`, same metadane/hasla: \`section="hasla"\`. Dalszy ciag: \`offset\` z komunikatu [...] (albo \`structuredContent.text_slice.next_offset\`).


## Twarde ograniczenia

- **Rate limiting** - CBOSA nie ma oficjalnego API. Konektor throttluje. NIE wysylaj burstow zapytan.
  MIN_INTERVAL_MS=500 jest bezpieczne dla ruchu INTERAKTYWNEGO (pojedyncze zapytania uzytkownika).
  Do BULK-HARVESTU to za szybko: 2026-07-19 ciagly bieg na 2 rps dostal pelny ban IP (403 na
  wszystkie sciezki, takze GET /doc i formularz /cbo/query), a 0.5 rps chodzilo 10 h czysto.
- **Sady administracyjne TYLKO** - dla sadow powszechnych/SN/TK/KIO uzyj mcp-saos.
- **\`structuredContent.citations\`** zawsze: title, url (orzeczenia.nsa.gov.pl), case_number, court, judgment_date, doc_id.
- **\`structuredContent.provenance\`** w kazdym udanym wyniku: source (URL CBOSA), retrieved_at, source_produced_at (null - CBOSA go nie podaje), processing (co zrobil konektor).
- **search: \`structuredContent.status\`** = ok albo degraded. Przy degraded \`structuredContent.partial_result\` mowi, ilu orzeczen nie pobrano, dlaczego i jak uzupelnic, a odpowiedz zaczyna sie od "Wynik niepelny". Powiedz o tym uzytkownikowi - to NIE jest pelna lista.
- **Bez modyfikacji tresci wyroku** - integralna kopia z CBOSA.

## Iteracja po bledach

Tool zwraca \`isError: true\` + tekst z prefixem \`[code]\`. Kody:
- \`missing_arg\` - brak doc_id (get_judgment) lub caseNumber (search_by_case).
- \`invalid_args\` - parametr ma zly TYP wobec inputSchema (np. query jako liczba, pageNumber jako tekst). Popraw typ i powtorz - to blad wywolania, nie zrodla.
- \`not_found\` - orzeczenie nie ma w CBOSA (HTTP 404/410 zrodla). Nie ponawiaj; sprobuj search z innym query lub czy nie sad powszechny.
- \`upstream_error\` - blad CBOSA (HTTP, timeout). Retry raz przed surface do uzytkownika.
- \`upstream_shape\` - CBOSA oddala strone 200 bez wynikow i bez swojego komunikatu "Nie znaleziono orzeczen" (blokada, captcha, zmiana ukladu). To NIE jest brak orzeczen - powiedz o awarii zrodla, nie ponawiaj w petli.
- \`source_unreachable\` - CBOSA zrywa polaczenie juz przy nawiazywaniu (awaria serwisu albo blokada sieci), mimo automatycznych ponowien. Nie ponawiaj; powiedz uzytkownikowi, zeby sprawdzil https://orzeczenia.nsa.gov.pl w przegladarce.
- \`forbidden\` - CBOSA odmowila dostepu (401/403). Nie ponawiaj, nie obchodz zabezpieczen - zglos czlowiekowi.

## Styl odpowiedzi

- Cytuj z sadem i datą: "III OSK 1377/23 (NSA, 2023-10-15)".
- Dla linii orzeczniczej sortuj chronologicznie.
- NIE wymyslaj sygnatur ani sklad sedziowskich - wszystko z \`structuredContent.citations\`.`;

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const READ_ONLY_ANNOTATIONS = {
    readOnlyHint: true,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: true, // CBOSA upstream live
} as const;

const TOOLS = [
    {
        name: "search",
        annotations: READ_ONLY_ANNOTATIONS,
        description:
            "Przeszukuje Centralna Baze Orzeczen Sadow Administracyjnych (CBOSA) - " +
            "Naczelny Sad Administracyjny + 16 wojewodzkich sadow administracyjnych. " +
            "TU zyje merytoryczne orzecznictwo RODO/UODO, podatkowe, celne, kontrola" +
            " decyzji administracji publicznej. SAOS NIE indeksuje tego pionu. " +
            "Zwraca strone 10 trafien (sygnatura, rodzaj, sad, data, fragment CBOSA wokol" +
            " trafienia); dla pierwszych 5 dodatkowo symbol, hasla tematyczne, organ, wynik" +
            " i teze/przedmiot sprawy - do oceny trafnosci. query to 'wszystkie slowa' (AND):" +
            " podawaj 2-4 terminy; przy 0 wynikow konektor sam lagodzi zapytanie i to zaznacza." +
            " CBOSA sortuje po dacie, nie po trafnosci - temat zawezaj filtrami" +
            " symbol/keywords/organ/judgmentType. Pelny tekst: get_judgment.",
        inputSchema: {
            type: "object",
            properties: {
                query: {
                    type: "string",
                    description:
                        "Slowa kluczowe (pole 'wszystkieSlowa' w CBOSA: WSZYSTKIE musza wystapic, z odmiana), " +
                        "np. 'nalezyta starannosc VAT' albo 'tajemnica skarbowa'. 2-4 terminy, nie zdanie.",
                },
                caseNumber: {
                    type: "string",
                    description:
                        "Sygnatura akt, np. 'III OSK 1377/23' (NSA) albo 'I SA/Gl 659/22' (WSA).",
                },
                court: {
                    type: "string",
                    description:
                        "Nazwa sadu (pelna). Domyslnie wszystkie sady administracyjne.",
                    enum: COURT_OPTIONS,
                },
                dateFrom: {
                    type: "string",
                    description:
                        "Data orzeczenia od (YYYY-MM-DD; przyjmowane tez YYYY, YYYY-MM, DD.MM.YYYY).",
                },
                dateTo: {
                    type: "string",
                    description:
                        "Data orzeczenia do (YYYY-MM-DD; przyjmowane tez YYYY, YYYY-MM, DD.MM.YYYY).",
                },
                symbol: {
                    type: "string",
                    description:
                        "Symbol sprawy CBOSA (pole 'symbole'), np. '6110' = podatek od towarow i uslug, " +
                        "'6112' = PIT, '6113' = CIT. Najskuteczniejszy filtr tematyczny.",
                },
                keywords: {
                    type: "string",
                    description:
                        "Haslo tematyczne CBOSA (pole 'hasla'), np. 'Podatek od towarów i usług', 'Ochrona danych osobowych'.",
                },
                organ: {
                    type: "string",
                    description:
                        "Rodzaj skarzonego organu (pole 'rodzajOrganu'), np. 'Dyrektor Izby Administracji Skarbowej'.",
                },
                judgmentType: {
                    type: "string",
                    description: "Rodzaj orzeczenia (pole 'rodzaj'). Domyslnie dowolny.",
                    enum: [...JUDGMENT_TYPES],
                },
                pageNumber: {
                    type: "number",
                    description:
                        "Numer strony (od 1). CBOSA zwraca stale 10 wynikow na strone. Do paginacji.",
                    minimum: 1,
                },
            },
            required: [],
        },
    },
    {
        name: "get_judgment",
        annotations: READ_ONLY_ANNOTATIONS,
        description:
            "Pobiera orzeczenie z CBOSA po jego doc_id (10-znakowy hex z wynikow 'search'). " +
            "Zwraca metadane (sygnatura, sad, data, sklad, symbol, hasla tematyczne, organ, " +
            "wynik, powolane przepisy), MAPE SEKCJI (tezy/sentencja/uzasadnienie/zdanie_odrebne " +
            "z pozycjami znakowymi) i fragment tresci (domyslnie 10000 znakow). Argumentacja sadu " +
            "jest w section='uzasadnienie'; dalsze partie przez offset.",
        inputSchema: {
            type: "object",
            properties: {
                doc_id: {
                    type: "string",
                    description:
                        "10-znakowy hex doc_id z URL CBOSA, np. '7E50984BB7'.",
                },
                section: {
                    type: "string",
                    enum: [...JUDGMENT_SECTIONS],
                    description:
                        "Skok do sekcji: 'tezy', 'sentencja', 'uzasadnienie' (argumentacja sadu), " +
                        "'zdanie_odrebne', albo 'hasla' = same metadane (hasla, symbol, organ, przepisy) bez tresci. " +
                        "Bez parametru: od poczatku tekstu.",
                },
                offset: {
                    type: "number",
                    description:
                        "Przesuniecie w znakach. Bez 'section' - od poczatku tekstu; z 'section' - " +
                        "wzgledem poczatku sekcji. Wartosc podana w komunikacie [...] / next_offset.",
                    minimum: 0,
                },
                maxChars: {
                    type: "number",
                    description: "Ile znakow tresci zwrocic (500-50000). Domyslnie 10000.",
                    minimum: 500,
                    maximum: 50000,
                },
            },
            required: ["doc_id"],
        },
    },
    {
        name: "search_by_case",
        annotations: READ_ONLY_ANNOTATIONS,
        description:
            "Skrot: szuka orzeczenia po sygnaturze. Odpowiednik search z parametrem " +
            "caseNumber. Jesli orzeczenie nie znajdzie sie - sygnatura moze byc z sadu " +
            "powszechnego/SN/TK/KIO (uzyj wtedy saos__search_by_case).",
        inputSchema: {
            type: "object",
            properties: {
                caseNumber: {
                    type: "string",
                    description: "Sygnatura akt, np. 'III OSK 1377/23'.",
                },
            },
            required: ["caseNumber"],
        },
    },
] as const;

// ---------------------------------------------------------------------------
// MCP Server setup
// ---------------------------------------------------------------------------

// Strukturalne kody bledow.
type ErrorCode =
    | "missing_arg"
    | "invalid_args"
    | "not_found"
    | "forbidden"
    | "upstream_shape"
    | "upstream_error"
    | "source_unreachable";

function errorResult(text: string, code: ErrorCode) {
    return {
        content: [{ type: "text" as const, text: `[${code}] ${text}` }],
        structuredContent: { error_code: code },
        isError: true,
    };
}

// --- Walidacja argumentow wobec ZADEKLAROWANEGO inputSchema ---------------
// setRequestHandler(CallToolRequestSchema) ze SDK waliduje tylko KOPERTE zadania;
// pola `arguments` NIE sprawdza wobec inputSchema danego toola. Skutek: `search`
// przyjmowal query jako liczbe/tablice i leciał dalej, podczas gdy get_judgment
// mial reczny `typeof === "string"`. Zewnetrzny audyt (Ahmad-Faraj/mcp-conformance,
// check `tools-call-invalid-args`) zlapal to na 4 konektorach floty.
// Zakres celowo waski: TYPY + pola WYMAGANE. `enum` NIE jest egzekwowany - dotad
// wartosc spoza listy szla do CBOSA i czasem dzialala, wiec zaostrzenie tego
// byloby zmiana zachowania szersza niz naprawiana wada (osobna decyzja).
// Nieznane pola przepuszczamy swiadomie (forward-compat ze starszymi klientami).
type JsonType = "string" | "number" | "integer" | "boolean" | "array" | "object";

function typeOk(v: unknown, t: JsonType): boolean {
    switch (t) {
        case "string":  return typeof v === "string";
        case "number":  return typeof v === "number" && Number.isFinite(v);
        case "integer": return typeof v === "number" && Number.isInteger(v);
        case "boolean": return typeof v === "boolean";
        case "array":   return Array.isArray(v);
        case "object":  return typeof v === "object" && v !== null && !Array.isArray(v);
        default:        return true;
    }
}

function describeType(v: unknown): string {
    if (Array.isArray(v)) return "array";
    if (v === null) return "null";
    return typeof v;
}

// Zwraca {msg, code} albo null. Kod rozrozniony celowo: BRAK pola wymaganego to
// nadal `missing_arg` (tak bylo przed ta zmiana i tak moga na to patrzec klienci),
// a `invalid_args` jest NOWE i dotyczy wylacznie zlego TYPU. Inaczej ta poprawka
// po cichu przemianowalaby istniejacy blad.
function validateArgs(
    toolName: string,
    args: Record<string, unknown>,
): { msg: string; code: ErrorCode } | null {
    const tool = TOOLS.find((t) => t.name === toolName);
    if (!tool) return null;
    const schema = tool.inputSchema as unknown as {
        properties?: Record<string, { type?: string | string[] }>;
        required?: readonly string[];
    };
    for (const req of schema.required ?? []) {
        if (args[req] === undefined || args[req] === null) {
            return { msg: `parametr '${req}' jest wymagany.`, code: "missing_arg" };
        }
    }
    for (const [key, val] of Object.entries(args)) {
        if (val === undefined || val === null) continue;
        const spec = schema.properties?.[key];
        if (!spec || !spec.type) continue;
        // `type` w JSON Schema moze byc UNIA (np. ["string","number"] w id).
        // Bez normalizacji takie pole wpadalo w `default: return true`, czyli
        // bylo ciche NIE-walidowane - zlapane przez generyczny test, nie przez
        // czytanie kodu.
        const types = (Array.isArray(spec.type) ? spec.type : [spec.type]) as JsonType[];
        if (!types.some((t) => typeOk(val, t))) {
            return {
                msg: `parametr '${key}' ma byc typu ${types.join(" | ")}, dostano ${describeType(val)}.`,
                code: "invalid_args",
            };
        }
    }
    return null;
}

const server = new Server(
    { name: "mcp-nsa", version: "1.5.2" }, // keep in sync with package.json "version"
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        annotations: t.annotations,
    })),
}));

const DETAIL_FETCH_LIMIT = 5;

/** Bledne argumenty wykryte po walidacji typow (np. nieczytelna data) - kod invalid_args. */
class ArgError extends Error {}

export function searchParamsFrom(args: Record<string, unknown>): SearchParams {
    const str = (k: string) => (typeof args[k] === "string" && (args[k] as string).trim() ? (args[k] as string).trim() : undefined);
    const date = (k: string, end: boolean) => {
        const v = str(k);
        if (v === undefined) return undefined;
        const n = normalizeDate(v, end);
        if (!n) throw new ArgError(`parametr '${k}' ma zly format daty: '${v}'. Uzyj YYYY-MM-DD (np. 2020-01-01).`);
        return n;
    };
    const p: SearchParams = {
        query: str("query"),
        caseNumber: str("caseNumber"),
        court: str("court"),
        dateFrom: date("dateFrom", false),
        dateTo: date("dateTo", true),
        pageNumber: typeof args.pageNumber === "number" ? args.pageNumber : undefined,
        symbol: str("symbol"),
        keywords: str("keywords"),
        organ: str("organ"),
        judgmentType: str("judgmentType"),
    };
    if (p.dateFrom && p.dateTo && p.dateFrom > p.dateTo) {
        throw new ArgError(`dateFrom (${p.dateFrom}) jest pozniejsza niz dateTo (${p.dateTo}).`);
    }
    return p;
}

async function handleSearch(args: Record<string, unknown>, headline: string) {
    const params = searchParamsFrom(args);
    const zrodla: string[] = [];
    let res = await nsaSearch(params, zrodla);
    // 0 wynikow na dlugim zapytaniu -> ponow ze zlagodzonym (CBOSA = AND wszystkich slow).
    // Tylko dla strony 1 i bez sygnatury (sygnatura to dopasowanie dokladne).
    let relaxation: Relaxation | null = null;
    if (res.total === 0 && res.entries.length === 0 && params.query && !params.caseNumber && (params.pageNumber ?? 1) === 1) {
        const attempts: { query: string; total: number }[] = [{ query: params.query, total: 0 }];
        for (const q of relaxedQueries(params.query)) {
            const r = await nsaSearch({ ...params, query: q }, zrodla);
            attempts.push({ query: q, total: r.total });
            if (r.entries.length > 0) {
                relaxation = { original: params.query, used: q, attempts };
                res = r;
                break;
            }
        }
    }
    // Sciagamy top-N pelnych metadanych zeby wystawic LLM-owi hasla/symbol/teze.
    const slice = res.entries.slice(0, DETAIL_FETCH_LIMIT);
    const detailed = new Map<string, JudgmentDetail>();
    const porazki: { doc_id: string; powod: string }[] = [];
    for (const e of slice) {
        try {
            detailed.set(e.doc_id, await nsaGetJudgment(e.doc_id, zrodla));
        } catch (err) {
            // Pojedyncza porazka nie topi calego wyszukiwania - ale MUSI byc policzona:
            // do 2026-10-13 tu stal pusty `catch {}` i citations kurczyly sie po cichu.
            porazki.push({
                doc_id: e.doc_id,
                powod: err instanceof CbosaHttpError ? `HTTP ${err.status}` : err instanceof Error ? err.message : String(err),
            });
        }
    }
    const skan = raportPobrania(slice.length, porazki);
    const tekst = formatSearchResults({
        entries: res.entries,
        total: res.total,
        summary: headline,
        detailed,
        conditions: res.conditions,
        relaxation,
        params,
    });
    return {
        content: [
            {
                type: "text",
                // Zdanie "Wynik niepelny" idzie na SAM POCZATEK - slaby model czyta poczatek odpowiedzi.
                text: skan.partial_result ? `${zdanieWynikNiepelny(skan.partial_result)}\n\n${tekst}` : tekst,
            },
        ],
        structuredContent: {
            status: skan.status,
            partial_result: skan.partial_result,
            total: res.total,
            query_relaxation: relaxation,
            cbosa_conditions: res.conditions,
            citations: res.entries.map((e) => {
                const d = detailed.get(e.doc_id);
                return d ? buildDetailCitation(d, e) : buildListCitation(e);
            }),
            provenance: provenance(zrodla, PROCESSING_SEARCH),
        },
    };
}

/** Trojstan pobrania metadanych: ok albo degraded z mianownikiem i powodem (bez cichego zera). */
function raportPobrania(proby: number, porazki: { doc_id: string; powod: string }[]) {
    if (porazki.length === 0) return { status: "ok" as const, partial_result: null };
    const powody = [...new Set(porazki.map((p) => p.powod))].join(", ");
    const brakujace = porazki.map((p) => p.doc_id);
    return {
        status: "degraded" as const,
        partial_result: {
            coverage: { unit: "metadane_orzeczen", total: proby, usable: proby - porazki.length },
            brakujace_doc_id: brakujace,
            czego_brakuje:
                `Metadanych ${porazki.length} z ${proby} orzeczen z tej strony wynikow nie pobrano ` +
                `(doc_id: ${brakujace.join(", ")}).`,
            dlaczego: `CBOSA nie oddala strony orzeczenia (${powody}).`,
            jak_uzupelnic: "Pobierz brakujace orzeczenia przez get_judgment z doc_id powyzej albo ponow search pozniej.",
        },
    };
}

function zdanieWynikNiepelny(p: { czego_brakuje: string; dlaczego: string }): string {
    return `Wynik niepelny: ${p.czego_brakuje} ${p.dlaczego}`;
}

// Claude Code (i niektore inne klienty MCP) pokazuja modelowi TYLKO structuredContent, gdy jest
// obecne - pelny tekst odpowiedzi (content[].text) wtedy ginie (zgloszone 2026-12-02: sklad zarzadu,
// tresc przepisu). Dlatego kazdy wynik z structuredContent dostaje w nim tez pole "text" z pelna trescia.
export function zPelnymTekstem<T>(wynik: T): T {
    const r = wynik as unknown as { content?: Array<{ type?: string; text?: string }>; structuredContent?: unknown };
    const sc = r?.structuredContent;
    if (!sc || typeof sc !== "object" || Array.isArray(sc) || !Array.isArray(r.content)) return wynik;
    const tekst = r.content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n\n");
    if (!tekst) return wynik;
    const klucz = "text" in (sc as Record<string, unknown>) ? "tresc_pelna" : "text";
    r.structuredContent = { [klucz]: tekst, ...(sc as Record<string, unknown>) };
    return wynik;
}
{
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const zarejestruj = server.setRequestHandler.bind(server) as (...a: any[]) => unknown;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (server as any).setRequestHandler = (schema: unknown, handler: (...a: any[]) => unknown) =>
        zarejestruj(
            schema,
            schema === CallToolRequestSchema
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                ? async (...a: any[]) => zPelnymTekstem(await handler(...a))
                : handler,
        );
}

server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const a = (args ?? {}) as Record<string, unknown>;

    // Bramka typow PRZED dispatchem - zeby zly typ konczyl sie czytelnym bledem
    // narzedzia, a nie zapytaniem do CBOSA ze smieciem w parametrze.
    const invalid = validateArgs(name, a);
    if (invalid) return errorResult(invalid.msg, invalid.code);

    try {
        switch (name) {
            case "search": {
                const filtry = (["symbol", "keywords", "organ", "judgmentType"] as const)
                    .filter((k) => typeof a[k] === "string" && a[k])
                    .map((k) => `, ${k}="${a[k]}"`)
                    .join("");
                const headline = `Wynik search(query="${a.query ?? ""}", caseNumber="${a.caseNumber ?? ""}", court="${a.court ?? "ALL"}", date=${a.dateFrom ?? "*"}..${a.dateTo ?? "*"}${filtry}):`;
                return await handleSearch(a, headline);
            }

            case "get_judgment": {
                if (!a.doc_id || typeof a.doc_id !== "string") {
                    return errorResult(
                        "parametr 'doc_id' (10-znakowy hex) jest wymagany.",
                        "missing_arg",
                    );
                }
                const view: TextView = {
                    section: typeof a.section === "string" ? a.section : undefined,
                    offset: typeof a.offset === "number" ? a.offset : undefined,
                    maxChars: typeof a.maxChars === "number" ? a.maxChars : undefined,
                };
                if (view.section && !(JUDGMENT_SECTIONS as readonly string[]).includes(view.section)) {
                    return errorResult(
                        `parametr 'section' musi byc jedna z wartosci: ${JUDGMENT_SECTIONS.join(", ")}.`,
                        "invalid_args",
                    );
                }
                const zrodla: string[] = [];
                const d = await nsaGetJudgment(a.doc_id, zrodla);
                const out = formatJudgment(d, view);
                const sl = out.slice;
                return {
                    content: [{ type: "text", text: out.text }],
                    structuredContent: {
                        citations: [buildDetailCitation(d)],
                        sections: (d.sections ?? []).map((x) => ({ key: x.key, label: x.label, start: x.index, length: x.length })),
                        text_slice: sl
                            ? {
                                  start: sl.start,
                                  end: sl.end,
                                  total: sl.total,
                                  section: sl.sectionUsed?.key ?? null,
                                  section_missing: sl.sectionMissing ?? null,
                                  next_offset: sl.hasMore ? sl.end : null,
                              }
                            : null,
                        provenance: provenance(zrodla, PROCESSING_JUDGMENT),
                    },
                };
            }

            case "search_by_case": {
                if (!a.caseNumber || typeof a.caseNumber !== "string") {
                    return errorResult("parametr 'caseNumber' jest wymagany.", "missing_arg");
                }
                return await handleSearch(
                    { caseNumber: a.caseNumber },
                    `Wynik search_by_case(caseNumber="${a.caseNumber}"):`,
                );
            }

            default:
                return errorResult(`Nieznane narzedzie: ${name}`, "missing_arg");
        }
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        // Klasyfikacja po STATUSIE, nie po tresci komunikatu: komunikat niesie URL z doc_id,
        // wiec do 2026-10-13 regex /404/ bral 5xx dla doc_id "8404..." za brak orzeczenia,
        // a 410 (tak CBOSA odpowiada na nieistniejacy doc_id - zmierzone) szedl jako
        // upstream_error "sprobuj ponownie".
        if (err instanceof CbosaHttpError && (err.status === 404 || err.status === 410)) {
            return errorResult(`Orzeczenie nie znalezione w CBOSA: ${msg}.`, "not_found");
        }
        if (err instanceof CbosaHttpError && (err.status === 401 || err.status === 403)) {
            return errorResult(
                `CBOSA odmowila dostepu: ${msg}. Nie ponawiaj i nie obchodz zabezpieczen - zglos czlowiekowi.`,
                "forbidden",
            );
        }
        if (err instanceof ArgError) {
            return errorResult(msg, "invalid_args");
        }
        if (err instanceof CbosaKsztaltBlad) {
            return errorResult(
                `${msg} To NIE jest brak orzeczen - powiedz uzytkownikowi o awarii zrodla.`,
                "upstream_shape",
            );
        }
        // 1.5.2: polaczenie zrywane juz przy nawiazywaniu (TLS) mimo ponowien - CBOSA nie odpowiada
        // z tej sieci (awaria serwisu albo blokada sieci/firewalla). "Sprobuj za chwile" bylo mylace.
        if (bladSieciPrzejsciowy(err) && !/HTTP timeout/i.test(msg)) {
            return errorResult(
                `Baza CBOSA (orzeczenia.nsa.gov.pl) jest niedostepna z tej sieci: polaczenie jest zrywane ` +
                    `juz przy nawiazywaniu (${msg}), mimo 3 prob. To nie jest blad zapytania. Nie ponawiaj teraz. ` +
                    `Powiedz uzytkownikowi, zeby otworzyl https://orzeczenia.nsa.gov.pl w przegladarce: jesli strona ` +
                    `tez nie dziala - awaria CBOSA (sprobowac pozniej); jesli dziala - siec/firewall/VPN blokuje ` +
                    `polaczenia programow z tym adresem (zglosic administratorowi sieci).`,
                "source_unreachable",
            );
        }
        return errorResult(
            `Blad komunikacji z CBOSA (orzeczenia.nsa.gov.pl): ${msg}. Sprobuj ponownie za chwile.`,
            "upstream_error",
        );
    }
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function main() {
    const transport = new StdioServerTransport();
    await server.connect(transport);
    process.stderr.write("mcp-nsa server started (stdio transport)\n");
}

// Uruchamiaj serwer tylko przy bezposrednim wykonaniu (node dist/index.js) -
// testy fixture importuja parsery z tego modulu bez startowania stdio transportu.
if (require.main === module) {
    main().catch((err) => {
        process.stderr.write(`Fatal error: ${err}\n`);
        process.exit(1);
    });
}

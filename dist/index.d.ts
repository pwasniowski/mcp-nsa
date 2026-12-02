#!/usr/bin/env node
/** Zerwane polaczenie (CBOSA potrafi zamknac gniazdo bez odpowiedzi: "socket hang up"). */
export declare function bladSieciPrzejsciowy(err: unknown): boolean;
export declare function extractDocIds(html: string): string[];
export declare function extractTotalResults(html: string): number;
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
export declare function expandCourt(short: string): string;
/** "I SA/Gd 441/26 - Wyrok WSA w Gdańsku z 2026-07-07" -> czesci. */
export declare function parseListTitle(title: string): Omit<ListEntry, "doc_id">;
export declare function parseSearchList(html: string): ListEntry[];
/** Warunki wyszukiwania, ktore CBOSA SAMA wypisuje nad lista ("Szukane słowa[podatek]").
 *  Pozwala sprawdzic, ktore filtry serwer naprawde zastosowal. */
export declare function extractConditions(html: string): string[];
export interface SectionHit {
    key: string;
    label: string;
    /** pozycja (znak) poczatku sekcji w `text` */
    index: number;
    length: number;
}
export declare const TEXT_SECTION_KEYS: readonly ["tezy", "sentencja", "uzasadnienie", "zdanie_odrebne"];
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
export declare function parseJudgmentHtml(html: string, doc_id: string): JudgmentDetail;
/** Tekst danej sekcji (bez naglowka "--- X ---"). */
export declare function sectionText(d: JudgmentDetail, key: string): string | undefined;
/**
 * Krotki opis PRZEDMIOTU sprawy z sentencji - z pominieciem skladu orzekajacego.
 * Sentencja CBOSA zaczyna sie od "<Sad> w skladzie: Przewodniczacy ... po rozpoznaniu ...
 * sprawy ze skargi ... w przedmiocie <X>" - przydatne jest dopiero od "sprawy"/"w przedmiocie".
 */
export declare function subjectSnippet(d: JudgmentDetail, max?: number): string | undefined;
/** Rodzaje orzeczen w select "rodzaj" formularza CBOSA (wartosci tekstowe). */
export declare const JUDGMENT_TYPES: readonly ["Wyrok", "Postanowienie", "Uchwała"];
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
export declare function buildSearchForm(params: SearchParams): Record<string, string>;
/** Normalizuje date do YYYY-MM-DD (format formularza CBOSA). null = nieczytelna. */
export declare function normalizeDate(v: string, end?: boolean): string | null;
/**
 * Kolejne, coraz luzniejsze wersje zapytania - na wypadek 0 wynikow. CBOSA wymaga
 * wystapienia WSZYSTKICH slow, wiec 8-wyrazowe pytanie z "w", "na", "art." itd.
 * prawie nigdy nic nie znajduje (zgloszenie: dlugie zapytanie 0, krotkie 7710).
 *   1. bez interpunkcji, cudzyslowow i slow nieznaczacych,
 *   2. 4 pierwsze slowa znaczace (rdzen pytania zwykle stoi na poczatku),
 *   3. 2 pierwsze slowa znaczace.
 */
export declare function relaxedQueries(query: string): string[];
export interface Relaxation {
    original: string;
    used: string;
    attempts: {
        query: string;
        total: number;
    }[];
}
export declare const JUDGMENT_SECTIONS: readonly ["tezy", "sentencja", "uzasadnienie", "zdanie_odrebne", "hasla"];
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
export declare function sliceJudgment(d: JudgmentDetail, view?: TextView): ContentSlice;
export declare function searchParamsFrom(args: Record<string, unknown>): SearchParams;
export declare function zPelnymTekstem<T>(wynik: T): T;
export {};
//# sourceMappingURL=index.d.ts.map
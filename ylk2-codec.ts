// ---------------------------------------------------------------------------
// YLK2 — the next-occurrence link codec in ROM pages
//
// The same storage scheme as YLK1 (link-codec.ts): US 5,153,831 ("Electronic
// Text", Peter N. Yianilos, Franklin Electronic Publishers, filed 1990). A
// search word is never written into the stream; each occurrence holds the way
// to the next occurrence of the same word, and the last one holds the lexicon
// row. The chain is both the text and its inverted index.
//
// YLK2 is a second rebuild, made without looking at YLK1, and it made
// different choices. Each is something a 1990 ROM could have used:
//
//   * ROM pages. The stream is cut into fixed pages (512 bytes by default).
//     Each page starts with two counts: its entries, and how many of them are
//     on a chain. No entry crosses a page end. A link names its target as
//     (pages ahead, number among the linked entries on that page): a
//     Huffman-coded size class of the page distance plus extra bits, then the
//     number in truncated binary. YLK1 counts the distance in entries along one
//     unbroken bit string; here a reader starts at the top of any page and
//     decodes one page per hop.
//   * Code tables chosen by the entry before, as YLK1's `contextDirectTerms`
//     does, but over every symbol, and only for previous symbols whose own
//     table saves more bits than it costs to store.
//   * Chapter links and verse marks instead of an anchor table. A chapter
//     mark links to the next chapter mark, the patent's own skip link; a verse
//     mark is a direct term, usually merged into a phrase with the punctuation
//     that ends the verse before it. A 7-byte-per-book table (code, chapters,
//     first entry) is the only index; any verse is book table, then chapter
//     links, then verse marks.
//   * Phrases of non-search words (", and", "of the", ". ¶"), picked by
//     merging the most frequent adjacent pair, as digram coders did.
//   * Case folding: one lexicon row for lord, Lord and LORD. Each row keeps its
//     usual shape, a lower-case word after a full stop or a verse start is read
//     capitalised, and an occurrence that differs uses a link symbol that names
//     its shape. Search already wanted these forms together.
//   * A packed lexicon: front coding, letters in Huffman codes, the first
//     occurrence as page and number.
//
// `joint` codes the distance class inside the symbol, as YLK1 codes its delta
// buckets. It saves well under 1% on the KJV, because the tables grow and the
// layout needs more room, so it is off by default.
//
// The text model: a text that starts with "%" uses build-kjv-data.js's
// markers (% book start, @ verse end, # chapter end, $ book end); anything
// else is one book of one chapter, one verse per line. Runs of spaces and tabs
// in a line become one space: the tokenizer stores spacing as "a space before
// every token but closing punctuation", plus a flip where the text differs.
// ---------------------------------------------------------------------------

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface Ylk2Config {
  /** ROM page size in bytes: a power of two from 16 up. */
  pageBytes: number;
  /**
   * Code tables by the entry before: "auto" gives a table to each previous
   * symbol whose table saves more than it costs; a number gives one to that
   * many of the most frequent symbols (0: one table for everything).
   */
  contexts: "auto" | number;
  /** Phrases of non-search terms coded as one direct term. */
  phrases: number;
  /** The fourth type of linking signal: every Nth occurrence also names its row. 0 disables it. */
  shortcutInterval: number;
  /** One lexicon row per word regardless of case. */
  caseFold: boolean;
  /** Code the page-distance class inside the symbol (tried; off by default). */
  joint: boolean;
  /** Book names for the book table's three-letter codes (marker texts). */
  bookNames?: readonly string[];
}

export const DEFAULT_YLK2_CONFIG: Ylk2Config = {
  pageBytes: 512,
  contexts: "auto",
  phrases: 64,
  shortcutInterval: 1000,
  caseFold: true,
  joint: false,
};

/**
 * Non-search words. The patent: "Prepositions, conjunctions, common verbs and
 * other words that are extremely common are not search words." It does not
 * print the list; this one is English function words plus the KJV's archaic
 * pronouns and verb forms, matched without regard to case. Anything without a
 * letter (punctuation, digits) is a direct term too.
 */
export const STOP_WORDS: ReadonlySet<string> = new Set(`
a an the
and but or nor for yet so that if because as than then when while whether lest neither either both also
of to in into unto upon on with by from at out up over under against before after among about through
without within toward towards above between down off until till beside
i me my mine myself we us our ours ourselves thou thee thy thine thyself ye you your yours yourselves
he him his himself she her hers herself it its itself they them their theirs themselves
this these those which who whom whose what whatsoever whosoever whoso
be is am are was were been being art hast hath has have had do doth dost did didst done
shall shalt will wilt would wouldest should shouldest may mayest might can canst could couldest must let
not no there here all every any even now thus therefore wherefore very more yea nay o oh
`.trim().split(/\s+/));

export const isSearchWord = (t: string): boolean => /^[A-Za-z]/.test(t) && !STOP_WORDS.has(t.toLowerCase());

export class Ylk2Error extends Error {}

// ---------------------------------------------------------------------------
// Text model: books, chapters, verses
// ---------------------------------------------------------------------------

export const FORM_MARKERS = 0;
export const FORM_LINES = 1;

export interface Book { code: string; chapters: number[] }
export interface Verse { book: number; chapter: number; verse: number; text: string }
export interface Corpus { form: number; books: Book[]; verses: Verse[] }

const oneSpace = (s: string): string => s.replace(/[ \t\r\f\v]+/g, " ").trim();

/** A three-character code: the name's first three letters, else its first two and last (Philemon after Philippians), else a number. */
function bookCode(i: number, taken: Set<string>, names?: readonly string[]): string {
  const name = names?.[i]?.replace(/[^A-Za-z0-9]/g, "").toUpperCase() ?? "";
  const tries = name.length >= 3 ? [name.slice(0, 3), name.slice(0, 2) + name.slice(-1)] : [];
  const code = tries.find((c) => !taken.has(c)) ?? `B${String(i + 1).padStart(2, "0")}`;
  taken.add(code);
  return code;
}

/** Read a text into books, chapters and verses (see the header for the two forms). */
export function parseText(text: string, bookNames?: readonly string[]): Corpus {
  const books: Book[] = [];
  const verses: Verse[] = [];
  if (!text.startsWith("%")) {
    const lines = text.split("\n");
    books.push({ code: "TXT", chapters: [lines.length] });
    lines.forEach((line, i) => verses.push({ book: 0, chapter: 1, verse: i + 1, text: oneSpace(line) }));
    return { form: FORM_LINES, books, verses };
  }
  let b = -1, ch = 1, v = 1, cur = "", open = false;
  const taken = new Set<string>();
  const end = () => {
    verses.push({ book: b, chapter: ch, verse: v, text: oneSpace(cur) });
    books[b].chapters[ch - 1]++;
    cur = "";
  };
  for (const c of text) {
    if (c === "%") {
      if (open) end();
      b++;
      books.push({ code: bookCode(b, taken, bookNames), chapters: [0] });
      ch = 1; v = 1; cur = ""; open = true;
    } else if (c === "@" || c === "#" || c === "$") {
      if (!open) throw new Ylk2Error(`a "${c}" marker outside a book`);
      end();
      if (c === "@") v++;
      else if (c === "#") { ch++; v = 1; books[b].chapters.push(0); }
      else open = false;
    } else cur += c;
  }
  if (open) end();
  return { form: FORM_MARKERS, books, verses };
}

/** The inverse of parseText, from the verse texts in order. */
export function formatText(form: number, books: readonly { nChapters: number }[], verseCounts: number[][], verseTexts: string[]): string {
  if (form === FORM_LINES) return verseTexts.join("\n");
  let out = "", i = 0;
  books.forEach((bk, b) => {
    out += "%";
    for (let c = 0; c < bk.nChapters; c++) {
      for (let v = 0; v < verseCounts[b][c]; v++) {
        out += verseTexts[i++];
        const lastVerse = v === verseCounts[b][c] - 1;
        out += !lastVerse ? "@" : c < bk.nChapters - 1 ? "#" : "$";
      }
    }
  });
  return out;
}

/** The text as YLK2 stores it: what a round trip gives back. */
export function normalizeText(text: string): string {
  const corpus = parseText(text);
  const counts = corpus.books.map((b) => b.chapters);
  return formatText(corpus.form, corpus.books.map((b) => ({ nChapters: b.chapters.length })), counts, corpus.verses.map((v) => v.text));
}

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

const WORD_RE = /[A-Za-z]+(?:['-][A-Za-z]+)*'?|\S/g;
/** Symbols that attach to the word before them (no space). */
const CLOSERS = new Set([".", ",", ";", ":", "?", "!", ")"]);
export const SENTENCE_ENDS: ReadonlySet<string> = new Set([".", "?", "!"]);

export const FLIP = "\u0001flip"; // the next token's spacing differs from the default rule
export const JOIN = "\u0002"; // between the parts of a phrase ("of" JOIN "the")
export const VMARK = "\u0003"; // verse mark: a new verse starts after the entry holding it
const CMARK = "\u0004chapter"; // chapter mark (a book start is a chapter mark too)

interface Token { t: string; flip: boolean }

function defaultSpace(prev: string | null, t: string): boolean {
  return prev !== null && !CLOSERS.has(t) && prev !== "(";
}

/** Tokens of one verse; `flip` marks a token whose spacing differs from defaultSpace. */
export function tokenize(text: string): Token[] {
  const out: Token[] = [];
  const re = new RegExp(WORD_RE.source, "g");
  let m: RegExpExecArray | null, prev: string | null = null;
  while ((m = re.exec(text))) {
    const t = m[0];
    const spaced = m.index > 0 && text[m.index - 1] === " ";
    out.push({ t, flip: spaced !== defaultSpace(prev, t) });
    prev = t;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Bits and canonical Huffman codes (Huffman 1952; canonical assignment as in
// Schwartz & Kallick 1964)
// ---------------------------------------------------------------------------

class BitWriter {
  private bytes: number[] = [];
  private cur = 0;
  private n = 0;
  len = 0;
  bit(b: number): void {
    this.cur = (this.cur << 1) | b;
    this.len++;
    if (++this.n === 8) { this.bytes.push(this.cur); this.cur = 0; this.n = 0; }
  }
  /** v in k bits, most significant first. */
  write(v: number, k: number): void { for (let i = k - 1; i >= 0; i--) this.bit(Math.floor(v / 2 ** i) % 2); }
  padTo(bits: number): void {
    if (this.len > bits) throw new Ylk2Error(`stream at ${this.len} bits, past ${bits}`);
    while (this.len < bits) this.bit(0);
  }
  finish(): Uint8Array {
    if (this.n) { this.bytes.push(this.cur << (8 - this.n)); this.cur = 0; this.n = 0; }
    return Uint8Array.from(this.bytes);
  }
}

class BitReader {
  constructor(private u8: Uint8Array, public pos = 0) {}
  bit(): number { const b = (this.u8[this.pos >>> 3] >>> (7 - (this.pos & 7))) & 1; this.pos++; return b; }
  read(k: number): number { let v = 0; for (let i = 0; i < k; i++) v = v * 2 + this.bit(); return v; }
}

const bitsFor = (n: number): number => (n <= 1 ? 0 : Math.ceil(Math.log2(n)));

/** Truncated binary: a value in [0, range) in floor(log2 range) or one more bit. */
function truncLen(v: number, range: number): number {
  if (range <= 1) return 0;
  const k = Math.floor(Math.log2(range)), u = 2 ** (k + 1) - range;
  return v < u ? k : k + 1;
}
function writeTrunc(w: BitWriter, v: number, range: number): void {
  if (v < 0 || v >= Math.max(range, 1)) throw new Ylk2Error(`value ${v} outside 0..${range - 1}`);
  if (range <= 1) return;
  const k = Math.floor(Math.log2(range)), u = 2 ** (k + 1) - range;
  if (v < u) w.write(v, k); else w.write(v + u, k + 1);
}
function readTrunc(r: BitReader, range: number): number {
  if (range <= 1) return 0;
  const k = Math.floor(Math.log2(range)), u = 2 ** (k + 1) - range;
  const v = r.read(k);
  return v < u ? v : v * 2 + r.bit() - u;
}

/** Page-distance classes 0, 1, 2-3, 4-7, …: a Huffman-coded class plus extra bits, as deflate does. */
const BUCKETS = 32;
export const bucketOf = (d: number): number => (d < 2 ? d : Math.floor(Math.log2(d)) + 1);
const bucketBase = (b: number): number => (b < 2 ? b : 2 ** (b - 1));
const bucketExtra = (b: number): number => (b < 2 ? 0 : b - 1);

const MAX_LEN = 24;

interface HuffTable { lengths: number[]; code: number[]; single: number }
interface HuffDecoder { single: number; count: Int32Array; sorted: number[]; max: number; lengths: number[] }

/** Code lengths for symbol counts (0 = absent). A lone symbol gets length 0: it costs nothing. */
function huffLengths(counts: ArrayLike<number>): number[] {
  let c = Array.from(counts);
  for (;;) {
    const L = lengthsOnce(c);
    let max = 0;
    for (const l of L) if (l > max) max = l;
    if (max <= MAX_LEN) return L;
    c = c.map((x) => (x ? Math.max(1, x >> 1) : 0)); // flatten until the longest code fits
  }
}

function lengthsOnce(counts: number[]): number[] {
  const syms: number[] = [];
  counts.forEach((c, i) => { if (c > 0) syms.push(i); });
  syms.sort((a, b) => counts[a] - counts[b] || a - b);
  const L = new Array<number>(counts.length).fill(0);
  const n = syms.length;
  if (n <= 1) return L;
  const W = new Float64Array(2 * n - 1), parent = new Int32Array(2 * n - 1);
  syms.forEach((s, i) => (W[i] = counts[s]));
  let leaf = 0, inner = n;
  for (let k = n; k < 2 * n - 1; k++) {
    const take = () => (leaf < n && (inner >= k || W[leaf] <= W[inner]) ? leaf++ : inner++);
    const a = take(), b = take();
    W[k] = W[a] + W[b];
    parent[a] = parent[b] = k;
  }
  const depth = new Int32Array(2 * n - 1);
  for (let k = 2 * n - 3; k >= 0; k--) depth[k] = depth[parent[k]] + 1;
  syms.forEach((s, i) => (L[s] = depth[i]));
  return L;
}

/** Canonical codes for lengths: shorter codes first, ties by symbol. */
function huffTable(lengths: number[], present: ArrayLike<number> | null = null): HuffTable {
  const syms: number[] = [];
  lengths.forEach((l, s) => { if (l > 0) syms.push(s); });
  syms.sort((a, b) => lengths[a] - lengths[b] || a - b);
  const code = new Array<number>(lengths.length).fill(-1);
  let c = 0, prev = syms.length ? lengths[syms[0]] : 0;
  for (const s of syms) { c *= 2 ** (lengths[s] - prev); prev = lengths[s]; code[s] = c++; }
  let single = -1; // a table with one symbol and length 0
  if (!syms.length && present) single = Array.prototype.findIndex.call(present, (x: number) => x > 0);
  return { lengths, code, single };
}

const buildHuff = (counts: ArrayLike<number>): HuffTable => huffTable(huffLengths(counts), counts);

function writeSym(w: BitWriter, t: HuffTable, s: number): void {
  if (t.single >= 0) { if (s !== t.single) throw new Ylk2Error(`symbol ${s} not in single-symbol table`); return; }
  if (t.code[s] < 0) throw new Ylk2Error(`symbol ${s} has no code`);
  w.write(t.code[s], t.lengths[s]);
}
const symLen = (t: HuffTable, s: number): number =>
  (t.single >= 0 ? (s === t.single ? 0 : Infinity) : t.code[s] < 0 ? Infinity : t.lengths[s]);

/** Table storage: symbol count, then either every length (dense) or (symbol, length) pairs. */
function writeHuff(w: BitWriter, t: HuffTable, S: number): void {
  const sb = bitsFor(S + 1), ib = bitsFor(S);
  const present = t.single >= 0 ? [t.single] : t.lengths.flatMap((l, s) => (l ? [s] : []));
  w.write(present.length, sb);
  const dense = S * 5 < present.length * (ib + 5);
  w.bit(dense ? 1 : 0);
  if (dense) for (let s = 0; s < S; s++) w.write(t.lengths[s] ?? 0, 5);
  else for (const s of present) { w.write(s, ib); w.write(t.single >= 0 ? 0 : t.lengths[s], 5); }
}

function readHuff(r: BitReader, S: number): HuffDecoder {
  const sb = bitsFor(S + 1), ib = bitsFor(S);
  const n = r.read(sb);
  const lengths = new Array<number>(S).fill(0);
  let single = -1;
  if (r.bit()) for (let s = 0; s < S; s++) lengths[s] = r.read(5);
  else for (let i = 0; i < n; i++) { const s = r.read(ib), l = r.read(5); lengths[s] = l; if (l === 0) single = s; }
  let max = 0;
  for (const l of lengths) if (l > max) max = l;
  const count = new Int32Array(max + 1);
  const sorted: number[] = [];
  lengths.forEach((l, s) => { if (l) { count[l]++; sorted.push(s); } });
  sorted.sort((a, b) => lengths[a] - lengths[b] || a - b);
  return { single, count, sorted, max, lengths };
}

function readSym(r: BitReader, d: HuffDecoder): number {
  if (d.single >= 0) return d.single;
  let code = 0, first = 0, index = 0;
  for (let len = 1; len <= d.max; len++) {
    code |= r.bit();
    const cnt = d.count[len];
    if (code - first < cnt) return d.sorted[index + code - first];
    index += cnt; first += cnt; first <<= 1; code <<= 1;
  }
  throw new Ylk2Error("bad Huffman code");
}

// ---------------------------------------------------------------------------
// Phrases of non-search terms
// ---------------------------------------------------------------------------

/**
 * Join the most frequent adjacent pair of direct terms, again and again. A
 * phrase never crosses a search word, a spacing flip or a chapter start; a
 * verse mark opens every verse that does not open a chapter and may end a
 * phrase (". ¶"), so search is unchanged. Returns the phrases in the order
 * they were made; the first n are the list for n phrases.
 */
export function pickPhrases(corpus: Corpus, maxMerges: number): string[][] {
  const vocab: string[][] = [], id = new Map<string, number>();
  const sym = (t: string) => { if (!id.has(t)) { id.set(t, vocab.length); vocab.push([t]); } return id.get(t)!; };
  const seq: number[] = [];
  const barrier = () => { if (seq[seq.length - 1] !== -1) seq.push(-1); };
  corpus.verses.forEach((v, vi) => {
    const pv = corpus.verses[vi - 1];
    const chapter = !pv || pv.book !== v.book || pv.chapter !== v.chapter;
    if (!chapter) { seq.push(sym(VMARK)); seq.push(-1); } else barrier();
    for (const { t, flip } of tokenize(v.text)) {
      if (isSearchWord(t) || flip) { barrier(); continue; }
      seq.push(sym(t));
    }
  });
  barrier();
  const s = Int32Array.from(seq);
  let len = s.length;
  const merges: string[][] = [];
  const cap = vocab.length + maxMerges;
  const counts = new Map<number, number>();
  for (let m = 0; m < maxMerges; m++) {
    counts.clear();
    for (let i = 0; i + 1 < len; i++) {
      const a = s[i], b = s[i + 1];
      if (a < 0 || b < 0) continue;
      const k = a * cap + b;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    let best = -1, bc = 0;
    for (const [k, c] of counts) if (c > bc || (c === bc && k < best)) { bc = c; best = k; }
    if (bc < 2) break;
    const a = Math.floor(best / cap), b = best % cap, n = vocab.length;
    vocab.push([...vocab[a], ...vocab[b]]);
    merges.push(vocab[n]);
    let w = 0;
    for (let i = 0; i < len; i++) {
      if (i + 1 < len && s[i] === a && s[i + 1] === b) { s[w++] = n; i++; } else s[w++] = s[i];
    }
    len = w;
  }
  return merges;
}

// ---------------------------------------------------------------------------
// Entries: the master list in reading order
// ---------------------------------------------------------------------------

interface Entries {
  /** direct terms (phrases joined with JOIN), FLIP, CMARK, or null for a search word's slot */
  master: (string | null)[];
  /** search words, in reading order */
  chain: string[];
  /** master index where each verse starts (a chapter mark, or after a verse mark) */
  verseMaster: number[];
}

function entries(corpus: Corpus, phrases: readonly string[][]): Entries {
  const byFirst = new Map<string, string[][]>();
  for (const parts of phrases) {
    if (!byFirst.has(parts[0])) byFirst.set(parts[0], []);
    byFirst.get(parts[0])!.push([...parts]);
  }
  for (const l of byFirst.values()) l.sort((a, b) => b.length - a.length);
  const items: Token[] = [];
  corpus.verses.forEach((v, vi) => {
    const pv = corpus.verses[vi - 1];
    const chapter = !pv || pv.book !== v.book || pv.chapter !== v.chapter;
    items.push({ t: chapter ? CMARK : VMARK, flip: false });
    for (const tk of tokenize(v.text)) items.push(tk);
  });
  const master: (string | null)[] = [], chain: string[] = [], verseMaster: number[] = [];
  for (let i = 0; i < items.length; i++) {
    const { t, flip } = items[i];
    if (t === CMARK) { verseMaster.push(master.length); master.push(CMARK); continue; }
    if (flip) master.push(FLIP);
    if (isSearchWord(t)) { master.push(null); chain.push(t); continue; }
    let term = t, last = t;
    for (const parts of byFirst.get(t) ?? []) {
      let j = 1;
      while (j < parts.length && items[i + j]?.t === parts[j] && !items[i + j].flip && !isSearchWord(parts[j])) j++;
      if (j === parts.length) { term = parts.join(JOIN); last = parts[j - 1]; i += j - 1; break; }
    }
    master.push(term);
    if (last === VMARK) verseMaster.push(master.length); // a verse mark ends its entry and the verse before it
  }
  return { master, chain, verseMaster };
}

// ---------------------------------------------------------------------------
// Case shapes
// ---------------------------------------------------------------------------

/** Shapes: 0 lower, 1 capitalised, 2 upper case (a possessive 's stays lower); 3 exact. */
export function applyShape(key: string, s: number): string {
  if (s === 0) return key;
  if (s === 1) return key.charAt(0).toUpperCase() + key.slice(1);
  return key.endsWith("'s") ? key.slice(0, -2).toUpperCase() + "'s" : key.toUpperCase();
}
function shapeOf(t: string): number {
  const k = t.toLowerCase();
  for (let s = 0; s < 3; s++) if (applyShape(k, s) === t) return s;
  return 3; // anything else keeps its own row, spelled as it is
}

// ---------------------------------------------------------------------------
// Encode
// ---------------------------------------------------------------------------

export const KIND = { direct: 0, chapter: 1, link: 2, end: 3, short: 4 } as const;
export const LEX_BLOCK = 16;
const MAGIC = [0x59, 0x4c, 0x4b, 0x32]; // "YLK2"
const SECTION_NAMES = ["", "params", "direct", "contexts", "tables", "lexicon", "books", "text"] as const;

export interface Ylk2Sizes {
  header: number; params: number; direct: number; contexts: number; tables: number;
  lexicon: number; books: number; text: number; total: number;
}

export interface Ylk2Stats {
  pageBytes: number; pages: number; entries: number; entriesPerPage: number;
  contextTables: number; codeTables: number; directTerms: number; phrases: number;
  lexiconWords: number; linkedEntries: number; directEntries: number; shortcutSignals: number;
  caseExceptions: number; bitsPerDirect: number; bitsPerLinkedEntry: number; bitsPerLinkField: number;
  padBytes: number; headerBytes: number; layoutPasses: number; linksSamePage: number;
  joint: boolean; escapes: number;
}

export interface Ylk2EncodeResult {
  bytes: Uint8Array;
  sizes: Ylk2Sizes;
  stats: Ylk2Stats;
  /** The phrases used, as parts. */
  phrases: string[][];
  verses: number;
}

export function encode(text: string, config: Partial<Ylk2Config> = {}): Ylk2EncodeResult {
  const opt: Ylk2Config = { ...DEFAULT_YLK2_CONFIG, ...config };
  const corpus = parseText(text, opt.bookNames);
  if (corpus.books.length > 255) throw new Ylk2Error("the book table holds at most 255 books");
  for (const b of corpus.books) if (b.chapters.length > 255) throw new Ylk2Error(`book ${b.code} has more than 255 chapters`);
  const phrases = opt.phrases > 0 ? pickPhrases(corpus, opt.phrases) : [];
  return encodeCorpus(corpus, opt, phrases);
}

function encodeCorpus(corpus: Corpus, opt: Ylk2Config, phrases: string[][]): Ylk2EncodeResult {
  const every = Math.max(0, opt.shortcutInterval | 0);
  const pageBytes = opt.pageBytes, pageBits = pageBytes * 8;
  const w = Math.log2(pageBytes) + 1; // entry-count bits per page
  if (!Number.isInteger(w) || pageBytes < 16 || pageBytes > 32768) throw new Ylk2Error("page size must be a power of two from 16 to 32768 bytes");
  const maxN = 2 ** w - 1;
  const fold = opt.caseFold;
  const nCtx = opt.contexts;
  const E = entries(corpus, phrases);
  const M = E.master, N = M.length;

  // ---- sentence starts before each linked slot (the reader tracks the same state)
  const slotAt: number[] = [], slotSS: boolean[] = [];
  {
    let ss = true;
    M.forEach((t, j) => {
      if (t === CMARK) ss = true;
      else if (t === null) { slotAt.push(j); slotSS.push(ss); ss = false; }
      else if (t !== FLIP) for (const x of t.split(JOIN)) ss = x === VMARK || SENTENCE_ENDS.has(x);
    });
  }
  if (!slotAt.length) throw new Ylk2Error("the text has no search words: nothing to link");

  // ---- lexicon rows
  const rowKeyOf = (t: string) => (fold && shapeOf(t) < 3 ? `f\u0000${t.toLowerCase()}` : `x\u0000${t}`);
  const groups = new Map<string, number[]>();
  E.chain.forEach((t, c) => {
    const k = rowKeyOf(t);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(c);
  });
  const rows = [...groups].map(([k, cs]) => {
    const folded = k[0] === "f";
    const stored = k.slice(2); // lower-case key, or the exact spelling
    let shape = 3;
    if (folded) {
      // the usual shape: the one that needs the fewest exceptions
      let best = Infinity;
      for (let d = 0; d < 3; d++) {
        let ex = 0;
        for (const c of cs) if (shapeOf(E.chain[c]) !== (slotSS[c] && d === 0 ? 1 : d)) ex++;
        if (ex < best) { best = ex; shape = d; }
      }
    }
    return { stored, shape, word: folded ? applyShape(stored, shape) : stored, cs };
  });
  rows.sort((a, b) => {
    const x = a.stored.toLowerCase(), y = b.stored.toLowerCase();
    if (x !== y) return x < y ? -1 : 1;
    if (a.shape !== b.shape) return a.shape === 3 ? 1 : b.shape === 3 ? -1 : 0;
    return a.stored < b.stored ? -1 : a.stored > b.stored ? 1 : 0;
  });
  const rowBits = bitsFor(rows.length);

  // ---- entries: symbol, row, target entry
  const dCount = new Map<string, number>();
  for (const t of M) if (t !== null && t !== CMARK) dCount.set(t, (dCount.get(t) ?? 0) + 1);
  const direct = [...dCount.keys()].sort((a, b) => dCount.get(b)! - dCount.get(a)! || (a < b ? -1 : 1));
  const dId = new Map(direct.map((t, i) => [t, i]));
  const D = direct.length;
  const SYM_CHAPTER = D, LINK0 = D + 1;
  const S = D + 1 + 12; // link symbols: 3 kinds x (predicted shape, lower, capitalised, upper)
  const symKind = (s: number): number =>
    (s < D ? KIND.direct : s === SYM_CHAPTER ? KIND.chapter : [KIND.link, KIND.end, KIND.short][Math.floor((s - LINK0) / 4)]);
  const hasLink = (s: number) => { const k = symKind(s); return k === KIND.chapter || k === KIND.link || k === KIND.short; };
  const hasRow = (s: number) => { const k = symKind(s); return k === KIND.end || k === KIND.short; };

  const sym = new Int32Array(N), row = new Int32Array(N).fill(-1), tgt = new Int32Array(N).fill(-1);
  let exceptions = 0, shortcuts = 0;
  M.forEach((t, j) => { if (t !== null && t !== CMARK) sym[j] = dId.get(t)!; });
  const marks: number[] = [];
  M.forEach((t, j) => { if (t === CMARK) marks.push(j); });
  // the last chapter mark has no next one; it points at the last linked word (never followed)
  const lastLinked = slotAt[slotAt.length - 1];
  if (!(lastLinked > marks[marks.length - 1])) throw new Ylk2Error("the last chapter has no search word to link its chapter mark to");
  marks.forEach((j, k) => { sym[j] = SYM_CHAPTER; tgt[j] = marks[k + 1] ?? lastLinked; });
  rows.forEach((r, ri) => {
    r.cs.forEach((c, k) => {
      const j = slotAt[c];
      const last = k === r.cs.length - 1;
      const kind = last ? 1 : every && (k + 1) % every === 0 ? 2 : 0; // link, end, short
      if (kind === 2) shortcuts++;
      let variant = 0;
      if (r.shape < 3) {
        const pred = slotSS[c] && r.shape === 0 ? 1 : r.shape;
        const s = shapeOf(E.chain[c]);
        if (s !== pred) { variant = 1 + s; exceptions++; }
      }
      sym[j] = LINK0 + kind * 4 + variant;
      if (kind !== 0) row[j] = ri;
      if (kind !== 1) tgt[j] = slotAt[r.cs[k + 1]];
    });
  });

  // ---- context classes and code tables: context 0, a page's first entry,
  // covers every symbol; the others count every neighbouring pair
  const symCount = new Float64Array(S);
  for (let j = 0; j < N; j++) symCount[sym[j]]++;
  const pair = new Float64Array(S * S);
  for (let j = 1; j < N; j++) pair[sym[j - 1] * S + sym[j]]++;
  const byFreq = [...symCount.keys()].filter((s) => symCount[s] > 0).sort((a, b) => symCount[b] - symCount[a] || a - b);
  let own = nCtx === "auto" ? chooseContexts(pair, S, S, symCount) : byFreq.slice(0, Math.min(Math.max(0, nCtx), byFreq.length));
  const ctxOf = new Int32Array(S);
  let C = 0;
  let tables: HuffTable[] = [];
  let lenOf: Float64Array[] = [];
  const setContexts = (list: number[]) => {
    own = list;
    ctxOf.fill(1);
    own.forEach((s, i) => (ctxOf[s] = 2 + i));
    C = 2 + own.length;
  };
  setContexts(own);
  {
    const counts = Array.from({ length: C }, () => new Float64Array(S));
    counts[0].set(symCount);
    for (let a = 0; a < S; a++) for (let b = 0; b < S; b++) if (pair[a * S + b]) counts[ctxOf[a]][b] += pair[a * S + b];
    tables = counts.map((c) => buildHuff(c));
    lenOf = tables.map((t) => Float64Array.from({ length: S }, (_, s) => symLen(t, s)));
  }

  // ---- page layout. Sizes depend on the layout (page distances, entry
  // counts), so pack with each entry's size under the previous layout, keep a
  // few bits spare per page for the changes, and repeat; a layout is good when
  // every page's entries fit. Keep the good layout with the fewest pages.
  const isAddr = Uint8Array.from(sym, (s) => (symKind(s) === KIND.direct ? 0 : 1));
  const hdr = 2 * w; // per page: entries, and how many of them are linked
  const page = new Int32Array(N), idx = new Int32Array(N), lidx = new Int32Array(N);
  let nPer: number[] = [], nLin: number[] = [];
  function pack(U: Float64Array, spare = 0) {
    nPer = []; nLin = [];
    let p = 0, fill = hdr, cnt = 0, lc = 0;
    const limit = pageBits - spare;
    for (let j = 0; j < N; j++) {
      if (fill + U[j] > limit || cnt === maxN) { nPer.push(cnt); nLin.push(lc); p++; fill = hdr; cnt = 0; lc = 0; }
      page[j] = p; idx[j] = cnt++; lidx[j] = lc; lc += isAddr[j]; fill += U[j];
    }
    nPer.push(cnt); nLin.push(lc);
  }
  /** [page distance, value, range]: the target's number among linked entries, relative on the same page. */
  const linkField = (j: number): [number, number, number] => {
    const t = tgt[j], d = page[t] - page[j];
    return d === 0 ? [d, lidx[t] - lidx[j] - 1, nLin[page[j]] - lidx[j] - 1] : [d, lidx[t], nLin[page[t]]];
  };
  let distLen: number[] | null = null;
  // joint codes: a linked symbol and its distance class are one code
  let NB = 0, Sc = S, ESC = -1, jointOn = false;
  const linkBase = new Int32Array(S).fill(-1);
  let nLinkBase = 0;
  for (let s = 0; s < S; s++) if (hasLink(s)) linkBase[s] = nLinkBase++;
  const cidOf = (j: number) => (jointOn && hasLink(sym[j]) ? S + linkBase[sym[j]] * NB + bucketOf(page[tgt[j]] - page[j]) : sym[j]);
  const ctxAt = (j: number) => (idx[j] === 0 ? 0 : ctxOf[sym[j - 1]]);
  /** Bits of entry j's code: its own, or an escape and the page-start code. */
  function codeLen(j: number): number {
    const c = cidOf(j), ctx = ctxAt(j), l = lenOf[ctx][c];
    if (Number.isFinite(l) || !jointOn || ctx === 0) return l;
    return lenOf[ctx][ESC] + lenOf[0][c];
  }
  function sizes(out: Float64Array) {
    for (let j = 0; j < N; j++) {
      const s = sym[j];
      let b = codeLen(j);
      if (!Number.isFinite(b)) throw new Ylk2Error(`entry ${j}: symbol ${cidOf(j)} has no code`);
      if (hasRow(s)) b += rowBits;
      if (hasLink(s)) {
        const [d, v, range] = linkField(j), bk = bucketOf(d);
        const dl = jointOn ? 0 : distLen ? distLen[bk] : 2 * bk + 1;
        if (!Number.isFinite(dl)) throw new Ylk2Error(`page distance ${d} has no class code`);
        b += dl + bucketExtra(bk) + truncLen(v, range);
      }
      out[j] = b;
    }
    return out;
  }
  const U = new Float64Array(N), Sz = new Float64Array(N);
  for (let j = 0; j < N; j++) U[j] = lenOf[j ? ctxOf[sym[j - 1]] : 0][sym[j]] + (hasRow(sym[j]) ? rowBits : 0) + (hasLink(sym[j]) ? 14 : 0);
  // a first layout fixes the distance-class table
  pack(U);
  sizes(Sz);
  pack(Sz);
  const bCount = new Float64Array(BUCKETS);
  bCount.fill(1, 0, bucketOf(Math.ceil(nPer.length * 1.5) + 16) + 1); // room for the layout to move
  for (let j = 0; j < N; j++) if (hasLink(sym[j])) bCount[bucketOf(page[tgt[j]] - page[j])] += 64;
  const distTable = buildHuff(bCount);
  distLen = Array.from(bCount, (_, b) => symLen(distTable, b));
  U.set(Sz);
  const fits = () => {
    let p = 0, used = hdr;
    for (let j = 0; j < N; j++) {
      if (page[j] !== p) { if (used > pageBits) return false; p = page[j]; used = hdr; }
      used += Sz[j];
    }
    return used <= pageBits;
  };
  let passes = 0;
  function settle() {
    let spare = 0, best: { pages: number; U: Float64Array; spare: number } | null = null, misses = 0, sinceBest = 0;
    for (let pass = 0; pass < 200; pass++, passes++) {
      pack(U, spare);
      sizes(Sz);
      if (fits()) {
        if (!best || nPer.length < best.pages) { best = { pages: nPer.length, U: Float64Array.from(U), spare }; sinceBest = 0; } else sinceBest++;
        misses = 0;
        if (sinceBest >= 6) break;
      } else if (++misses >= 3) { spare += 8; misses = 0; } // predictions keep missing: keep more spare bits
      U.set(Sz);
    }
    if (!best) throw new Ylk2Error("page layout did not settle");
    pack(best.U, best.spare);
    sizes(Sz);
    if (!fits()) throw new Ylk2Error("best page layout no longer fits");
  }
  settle();
  let escapes = 0;
  if (opt.joint) {
    // Codes now depend on the layout and the layout on the codes: count the
    // joint symbols under the current layout, rebuild the tables, settle the
    // layout again, and repeat a few times. Escapes catch what still moves.
    NB = bucketOf(Math.ceil(nPer.length * 1.5) + 16) + 1;
    Sc = S + nLinkBase * NB + 1;
    ESC = Sc - 1;
    jointOn = true;
    for (let round = 0; round < 3; round++) {
      const symJ = new Float64Array(Sc), pairJ = new Float64Array(S * Sc);
      for (let j = 0; j < N; j++) {
        const c = cidOf(j);
        symJ[c]++;
        if (j) pairJ[sym[j - 1] * Sc + c]++;
      }
      if (round === 0 && nCtx === "auto") setContexts(chooseContexts(pairJ, S, Sc, symCount));
      const counts = Array.from({ length: C }, () => new Float64Array(Sc));
      counts[0].set(symJ);
      // the page-start table has a code for every symbol the layout could need
      for (let s = 0; s < S; s++) {
        if (!symCount[s]) continue;
        if (hasLink(s)) for (let bk = 0; bk < NB; bk++) counts[0][S + linkBase[s] * NB + bk] += 0.5;
        else counts[0][s] += 0.5;
      }
      for (let a = 0; a < S; a++) {
        const r = pairJ.subarray(a * Sc, a * Sc + Sc), t = counts[ctxOf[a]];
        for (let c = 0; c < Sc; c++) if (r[c]) t[c] += r[c];
      }
      for (let c = 1; c < C; c++) counts[c][ESC] = 1;
      tables = counts.map((c) => buildHuff(c));
      lenOf = tables.map((t) => Float64Array.from({ length: Sc }, (_, s) => symLen(t, s)));
      sizes(Sz);
      U.set(Sz);
      settle();
    }
    for (let j = 0; j < N; j++) if (idx[j] && !Number.isFinite(lenOf[ctxAt(j)][cidOf(j)])) escapes++;
  }
  const pages = nPer.length;
  const stride = 2 ** w;
  const gid = (j: number) => page[j] * stride + idx[j];
  let maxLin = 0;
  for (const x of nLin) if (x > maxLin) maxLin = x;
  const wl = Math.max(1, bitsFor(maxLin));

  // ---- write the pages
  const bw = new BitWriter();
  let curPage = -1;
  for (let j = 0; j < N; j++) {
    if (page[j] !== curPage) {
      curPage = page[j];
      bw.padTo(curPage * pageBits);
      bw.write(nPer[curPage], w);
      bw.write(nLin[curPage], w);
    }
    const start = bw.len, s = sym[j], c = cidOf(j), ctx = ctxAt(j);
    if (jointOn && ctx && !Number.isFinite(lenOf[ctx][c])) { writeSym(bw, tables[ctx], ESC); writeSym(bw, tables[0], c); }
    else writeSym(bw, tables[ctx], c);
    if (hasRow(s)) bw.write(row[j], rowBits);
    if (hasLink(s)) {
      const [d, v, range] = linkField(j), bk = bucketOf(d);
      if (!jointOn) writeSym(bw, distTable, bk);
      bw.write(d - bucketBase(bk), bucketExtra(bk));
      writeTrunc(bw, v, range);
    }
    if (bw.len - start !== Sz[j]) throw new Ylk2Error(`entry ${j}: wrote ${bw.len - start} bits, sized ${Sz[j]}`);
    if (bw.len > (curPage + 1) * pageBits) throw new Ylk2Error(`page ${curPage} overflows`);
  }
  const text = bw.finish(); // the last page stops at its last entry

  // ---- sections
  const pw = bitsFor(pages);
  const params = new BitWriter();
  // version 1; version 2 adds the class count of joint codes
  const fields: [number, number][] = [
    [jointOn ? 2 : 1, 8], [fold ? 1 : 0, 8], [1, 8], [pageBytes, 16], [w, 8], [rows.length, 24], [pages, 24],
    [D, 16], [C, 16], [corpus.books.length, 8], [wl, 8], ...(jointOn ? [[NB, 8] as [number, number]] : []),
  ];
  for (const [v, k] of fields) params.write(v, k);
  const directSec: number[] = [];
  for (const t of direct) {
    const b = t === FLIP ? [1] : [...ENCODER.encode(t)];
    directSec.push(b.length, ...b);
  }
  const ctxSec = new BitWriter();
  for (const s of own) ctxSec.write(s, 16);
  const tabSec = new BitWriter();
  for (const t of tables) writeHuff(tabSec, t, Sc);
  if (!jointOn) writeHuff(tabSec, distTable, BUCKETS);
  // first occurrence: page, and number among that page's linked entries
  const firstOf = rows.map((r) => { const j = slotAt[r.cs[0]]; return page[j] * 2 ** wl + lidx[j]; });
  const lex = lexiconPacked(rows, firstOf, fold, pw, wl);
  const books: number[] = [];
  {
    let v = 0;
    corpus.books.forEach((b) => {
      const g = gid(E.verseMaster[v]);
      v += b.chapters.reduce((x, y) => x + y, 0);
      books.push(...[...b.code.padEnd(3, " ")].map((c) => c.charCodeAt(0) & 255), b.chapters.length, (g >>> 16) & 255, (g >>> 8) & 255, g & 255);
    });
  }
  const sections: [number, Uint8Array][] = [
    [1, params.finish()], [2, Uint8Array.from(directSec)], [3, ctxSec.finish()],
    [4, tabSec.finish()], [5, lex], [6, Uint8Array.from(books)], [7, text],
  ];
  const headLen = 8 + sections.length * 9;
  let total = headLen;
  for (const [, data] of sections) total += data.length;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  out.set(MAGIC, 0);
  out[4] = 1;
  out[5] = corpus.form;
  out[6] = sections.length;
  let p = headLen;
  sections.forEach(([id, data], i) => {
    const h = 8 + i * 9;
    out[h] = id;
    dv.setUint32(h + 1, p);
    dv.setUint32(h + 5, data.length);
    out.set(data, p);
    p += data.length;
  });

  // ---- stats
  const sz = { header: headLen, total } as Ylk2Sizes;
  for (const [id, data] of sections) (sz as any)[SECTION_NAMES[id]] = data.length;
  let linkBits = 0, links = 0, directBits = 0, directN = 0, rowEntryBits = 0, used = 0, same = 0;
  for (let j = 0; j < N; j++) {
    const s = sym[j];
    used += Sz[j];
    if (symKind(s) === KIND.direct) { directBits += Sz[j]; directN++; }
    else rowEntryBits += Sz[j];
    if (hasLink(s)) {
      const [d, v, range] = linkField(j), bk = bucketOf(d);
      links++;
      linkBits += (jointOn ? 0 : distLen![bk]) + bucketExtra(bk) + truncLen(v, range);
      if (d === 0) same++;
    }
  }
  const padBits = text.length * 8 - used - pages * hdr; // the last page is not padded
  return {
    bytes: out,
    sizes: sz,
    phrases,
    verses: corpus.verses.length,
    stats: {
      pageBytes, pages, entries: N, entriesPerPage: N / pages, contextTables: own.length, codeTables: C + (jointOn ? 0 : 1),
      directTerms: D, phrases: phrases.length, lexiconWords: rows.length, linkedEntries: E.chain.length, directEntries: directN,
      shortcutSignals: shortcuts, caseExceptions: exceptions,
      bitsPerDirect: directBits / Math.max(1, directN), bitsPerLinkedEntry: rowEntryBits / Math.max(1, N - directN),
      bitsPerLinkField: linkBits / Math.max(1, links),
      padBytes: Math.round(padBits / 8), headerBytes: Math.round((pages * hdr) / 8), layoutPasses: passes,
      linksSamePage: same / Math.max(1, links), joint: jointOn, escapes,
    },
  };
}

/** Previous symbols whose own code table saves more bits than storing it costs. */
function chooseContexts(pair: Float64Array, S: number, Sc: number, symCount: Float64Array): number[] {
  const sb = bitsFor(Sc + 1), ib = bitsFor(Sc);
  const tableBits = (L: number[]) => { let n = 0; for (const l of L) if (l) n++; return sb + 1 + Math.min(Sc * 5, Math.max(n, 1) * (ib + 5)); };
  const cost = (c: ArrayLike<number>, L: number[]) => { let b = 0; for (let s = 0; s < Sc; s++) if (c[s]) b += c[s] * L[s]; return b; };
  const cands: number[] = [];
  for (let a = 0; a < S; a++) if (symCount[a] > 0) cands.push(a);
  const own = cands.map((a) => { const r = pair.subarray(a * Sc, a * Sc + Sc); return { a, r, L: huffLengths(r) }; });
  let pick = new Set<number>();
  for (let it = 0; it < 6; it++) {
    // the shared table: successors of every symbol without its own table
    const shared = new Float64Array(Sc);
    for (const { a, r } of own) if (!pick.has(a)) for (let s = 0; s < Sc; s++) shared[s] += r[s];
    for (let s = 0; s < Sc; s++) if (Sc === S ? symCount[s] > 0 : shared[s] > 0) shared[s] += 0.25; // keep a code for anything
    const LS = huffLengths(shared);
    const next = new Set(own.filter(({ r, L }) => cost(r, LS) - cost(r, L) - tableBits(L) > 0).map((x) => x.a));
    const same = next.size === pick.size && [...next].every((a) => pick.has(a));
    pick = next;
    if (same) break;
  }
  return [...pick].sort((a, b) => symCount[b] - symCount[a] || a - b);
}

/**
 * Packed lexicon: per block of 16 a 24-bit bit offset; per row the shared
 * prefix length (Huffman), the rest of the word in Huffman-coded letters
 * ending with an end code, the usual shape (2 bits, case-folded files), and
 * the first occurrence as page and number among the page's linked entries.
 */
function lexiconPacked(rows: { stored: string; shape: number }[], first: number[], fold: boolean, pw: number, wl: number): Uint8Array {
  const stored = rows.map((r) => r.stored);
  const pre: number[] = [], chars = new Map<string, number>();
  let prev = "";
  stored.forEach((s, i) => {
    if (i % LEX_BLOCK === 0) prev = "";
    let k = 0;
    while (k < 15 && k < prev.length && k < s.length && prev[k] === s[k]) k++;
    pre.push(k);
    for (const c of s.slice(k)) chars.set(c, (chars.get(c) ?? 0) + 1);
    chars.set("", (chars.get("") ?? 0) + 1);
    prev = s;
  });
  const alphabet = [...chars.keys()].sort();
  const cId = new Map(alphabet.map((c, i) => [c, i]));
  const preCount = new Float64Array(16);
  pre.forEach((k, i) => { if (i % LEX_BLOCK) preCount[k]++; });
  const preT = huffTable(huffLengths(preCount), preCount);
  const chrCount = Float64Array.from(alphabet, (c) => chars.get(c)!);
  const chrT = huffTable(huffLengths(chrCount), chrCount);
  const head = new BitWriter();
  head.write(alphabet.length, 16);
  for (const c of alphabet) { const b = ENCODER.encode(c); head.write(b.length, 8); for (const x of b) head.write(x, 8); }
  writeHuff(head, preT, 16);
  writeHuff(head, chrT, alphabet.length);
  const body = new BitWriter(), blocks: number[] = [];
  stored.forEach((s, i) => {
    if (i % LEX_BLOCK === 0) blocks.push(body.len);
    else writeSym(body, preT, pre[i]);
    for (const c of s.slice(pre[i])) writeSym(body, chrT, cId.get(c)!);
    writeSym(body, chrT, cId.get("")!);
    if (fold) body.write(rows[i].shape, 2);
    const g = first[i], stride = 2 ** wl;
    body.write(Math.floor(g / stride), pw);
    body.write(g % stride, wl);
  });
  const h = head.finish(), b = body.finish();
  const out = new Uint8Array(4 + h.length + blocks.length * 3 + b.length);
  out.set([(h.length >>> 16) & 255, (h.length >>> 8) & 255, h.length & 255, 0], 0);
  out.set(h, 4);
  blocks.forEach((x, i) => out.set([(x >>> 16) & 255, (x >>> 8) & 255, x & 255], 4 + h.length + i * 3));
  out.set(b, 4 + h.length + blocks.length * 3);
  return out;
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

/** One decoded page. Entries are numbered on the page; ids are page * 2^w + number. */
export interface Ylk2Page {
  n: number;
  /** linked entries on the page (link targets) */
  nL: number;
  sym: Int16Array;
  row: Int32Array;
  /** target page, or -1 */
  tp: Int32Array;
  /** target number among the linked entries on page tp */
  tm: Int32Array;
  /** page-distance class of the link, or -1 */
  bk: Int8Array;
  /** entry numbers of the linked entries, in order */
  addr: number[];
  /** bit offset of each entry within the text section, plus the end of the last */
  start: Float64Array;
  /** per entry: [code (with escape), row, distance class, distance extra, number] bit lengths */
  fields: Uint8Array;
}

export interface BitField { kind: "code" | "raw"; label: string; bits: string }

export interface Ylk2Entry {
  id: number;
  cls: "direct" | "mark" | "fwd" | "end" | "short";
  sym: number;
  variant: number;
  row?: number;
  /** the next occurrence (or next chapter mark), resolved on demand */
  readonly next: number | undefined;
  targetPage: number;
  targetNumber: number;
  pageDistance: number;
}

export interface VerseToken { t: string; linked: boolean; flip: boolean; at?: number; hops?: number; phrase?: boolean }

export class Ylk2Text {
  readonly u8: Uint8Array;
  readonly sizes: Record<string, number>;
  readonly form: number;
  fold = false;
  pageBytes = 0;
  pageBits = 0;
  w = 0;
  wl = 0;
  stride = 0;
  pages = 0;
  D = 0;
  S = 0;
  Sc = 0;
  ESC = -1;
  NB = 0;
  joint = false;
  rowBits = 0;
  endId = 0;
  directTerms: string[] = [];
  endsVerse: boolean[] = [];
  ctxOf: Int32Array = new Int32Array(0);
  contextSymbols: number[] = [];
  tables: HuffDecoder[] = [];
  distTable: HuffDecoder | null = null;
  words: string[] = [];
  stored: string[] = [];
  shape: Int8Array = new Int8Array(0);
  /** page * 2^wl + number among the page's linked entries */
  first: Float64Array = new Float64Array(0);
  books: { code: string; nChapters: number; start: number }[] = [];
  /** When a Set, every page a read touches is added to it: what a ROM reader would decode. */
  touched: Set<number> | null = null;
  private text: Uint8Array;
  private linkBases: number[] = [];
  private cache = new Map<number, Ylk2Page>();
  private _verseStart: Float64Array | null = null;
  private _rows: Int32Array | null = null;
  private _refs: [number, number, number][] | null = null;
  private _chapterVerses: number[][] | null = null;

  constructor(buf: Uint8Array | ArrayBuffer) {
    const u8 = (this.u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf));
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    for (let i = 0; i < 4; i++) if (u8[i] !== MAGIC[i]) throw new Ylk2Error("not a YLK2 container");
    this.form = u8[5];
    const sec: Record<number, Uint8Array> = {};
    for (let i = 0; i < u8[6]; i++) {
      const h = 8 + i * 9;
      const off = dv.getUint32(h + 1), len = dv.getUint32(h + 5);
      sec[u8[h]] = u8.subarray(off, off + len);
    }
    this.sizes = { header: 8 + u8[6] * 9 };
    for (const k in sec) this.sizes[SECTION_NAMES[+k]] = sec[k].length;
    const pr = new BitReader(sec[1]);
    const [ver, fold, , pageBytes, w, nRows, pages, D, C, nBooks, wl] = [8, 8, 8, 16, 8, 24, 24, 16, 16, 8, 8].map((k) => pr.read(k));
    this.joint = ver === 2;
    this.NB = this.joint ? pr.read(8) : 0;
    Object.assign(this, { fold: !!fold, pageBytes, pageBits: pageBytes * 8, w, wl, stride: 2 ** w, pages, D });
    this.S = D + 13;
    for (let s = D; s < this.S; s++) if (this.hasLink(s)) this.linkBases.push(s);
    this.Sc = this.joint ? this.S + this.linkBases.length * this.NB + 1 : this.S;
    this.ESC = this.joint ? this.Sc - 1 : -1;
    this.rowBits = bitsFor(nRows);
    this.text = sec[7];
    this.endId = pages * this.stride;
    this.readDirect(sec[2]);
    // the context of each symbol as the previous entry: its own table, or the shared one (1)
    this.ctxOf = new Int32Array(this.S).fill(1);
    const cr = new BitReader(sec[3]);
    for (let i = 0; i < C - 2; i++) { const s = cr.read(16); this.ctxOf[s] = 2 + i; this.contextSymbols.push(s); }
    const tr = new BitReader(sec[4]);
    this.tables = Array.from({ length: C }, () => readHuff(tr, this.Sc));
    if (!this.joint) this.distTable = readHuff(tr, BUCKETS);
    this.readLexicon(sec[5], nRows);
    this.readBooks(sec[6], nBooks);
  }

  private readDirect(b: Uint8Array): void {
    for (let p = 0; p < b.length; ) {
      const len = b[p];
      const s = b.subarray(p + 1, p + 1 + len);
      this.directTerms.push(len === 1 && s[0] === 1 ? FLIP : DECODER.decode(s));
      p += 1 + len;
    }
    this.endsVerse = this.directTerms.map((t) => t.endsWith(VMARK));
  }

  private readLexicon(b: Uint8Array, n: number): void {
    this.words = new Array(n);
    this.stored = new Array(n);
    this.shape = new Int8Array(n).fill(3);
    this.first = new Float64Array(n);
    const hl = (b[0] << 16) | (b[1] << 8) | b[2];
    const hr = new BitReader(b.subarray(4, 4 + hl));
    const na = hr.read(16), alphabet: string[] = [];
    for (let i = 0; i < na; i++) {
      const len = hr.read(8);
      const x: number[] = [];
      for (let k = 0; k < len; k++) x.push(hr.read(8));
      alphabet.push(DECODER.decode(Uint8Array.from(x)));
    }
    const preT = readHuff(hr, 16), chrT = readHuff(hr, na);
    const blocks = Math.ceil(n / LEX_BLOCK);
    const r = new BitReader(b.subarray(4 + hl + blocks * 3));
    const pw = bitsFor(this.pages);
    let prev = "";
    for (let i = 0; i < n; i++) {
      const k = i % LEX_BLOCK === 0 ? 0 : readSym(r, preT);
      let s = prev.slice(0, k);
      for (let c; (c = alphabet[readSym(r, chrT)]) !== ""; ) s += c;
      if (this.fold) this.shape[i] = r.read(2);
      const pg = r.read(pw), m = r.read(this.wl);
      this.stored[i] = s;
      this.words[i] = this.shape[i] < 3 ? applyShape(s, this.shape[i]) : s;
      this.first[i] = pg * 2 ** this.wl + m;
      prev = s;
    }
  }

  private readBooks(b: Uint8Array, n: number): void {
    for (let i = 0, p = 0; i < n; i++, p += 7) {
      this.books.push({ code: String.fromCharCode(b[p], b[p + 1], b[p + 2]).trim(), nChapters: b[p + 3], start: (b[p + 4] << 16) | (b[p + 5] << 8) | b[p + 6] });
    }
  }

  // ------------------------------------------------------------ pages

  /** A page's header: its linked entries (the header holds entries, then linked). */
  linkedOn(p: number): number {
    this.touched?.add(p);
    return new BitReader(this.text, p * this.pageBits + this.w).read(this.w);
  }

  /** Decode page p from its start: per entry its symbol, row, target and bit fields. */
  page(p: number): Ylk2Page {
    this.touched?.add(p);
    let pg = this.cache.get(p);
    if (pg) return pg;
    const r = new BitReader(this.text, p * this.pageBits);
    const n = r.read(this.w), nL = r.read(this.w);
    pg = {
      n, nL, sym: new Int16Array(n), row: new Int32Array(n).fill(-1), tp: new Int32Array(n).fill(-1), tm: new Int32Array(n),
      bk: new Int8Array(n).fill(-1), addr: [], start: new Float64Array(n + 1), fields: new Uint8Array(n * 5),
    };
    let prev = -1;
    for (let k = 0; k < n; k++) {
      pg.start[k] = r.pos;
      let at = r.pos;
      let s = readSym(r, this.tables[k === 0 ? 0 : this.ctxOf[prev]]), bk = -1;
      if (s === this.ESC) s = readSym(r, this.tables[0]);
      if (this.joint && s >= this.S) { const x = s - this.S; s = this.linkBases[Math.floor(x / this.NB)]; bk = x % this.NB; }
      pg.fields[k * 5] = r.pos - at;
      pg.sym[k] = s;
      const kind = this.kindOf(s);
      const my = pg.addr.length;
      if (kind !== KIND.direct) pg.addr.push(k);
      if (kind === KIND.end || kind === KIND.short) { at = r.pos; pg.row[k] = r.read(this.rowBits); pg.fields[k * 5 + 1] = r.pos - at; }
      if (kind === KIND.link || kind === KIND.short || kind === KIND.chapter) {
        at = r.pos;
        if (!this.joint) bk = readSym(r, this.distTable!);
        pg.fields[k * 5 + 2] = r.pos - at;
        at = r.pos;
        const d = bucketBase(bk) + r.read(bucketExtra(bk));
        pg.fields[k * 5 + 3] = r.pos - at;
        at = r.pos;
        pg.bk[k] = bk;
        pg.tp[k] = p + d;
        pg.tm[k] = d === 0 ? my + 1 + readTrunc(r, nL - my - 1) : readTrunc(r, this.linkedOn(p + d));
        pg.fields[k * 5 + 4] = r.pos - at;
      }
      prev = s;
    }
    pg.start[n] = r.pos;
    this.cache.set(p, pg);
    return pg;
  }

  hasLink(s: number): boolean { const k = this.kindOf(s); return k === KIND.link || k === KIND.short || k === KIND.chapter; }

  kindOf(s: number): number {
    return s < this.D ? KIND.direct : s === this.D ? KIND.chapter : [KIND.link, KIND.end, KIND.short][Math.floor((s - this.D - 1) / 4)];
  }

  /** The entry with this id. */
  entry(id: number): Ylk2Entry {
    const p = Math.floor(id / this.stride), k = id % this.stride;
    const pg = this.page(p);
    if (k >= pg.n) throw new Ylk2Error(`no entry ${k} on page ${p}`);
    const s = pg.sym[k], kind = this.kindOf(s);
    const cls = (["direct", "mark", "fwd", "end", "short"] as const)[kind];
    const tp = pg.tp[k], tm = pg.tm[k];
    const self = this;
    return {
      id, cls, sym: s, variant: s > this.D ? (s - this.D - 1) % 4 : 0, row: pg.row[k] >= 0 ? pg.row[k] : undefined,
      get next() { return tp < 0 ? undefined : self.linkedId(tp, tm); },
      targetPage: tp, targetNumber: tm, pageDistance: tp < 0 ? -1 : tp - p,
    };
  }

  /** Entry id of the m-th linked entry on page p (decodes that page). */
  linkedId(p: number, m: number): number { return p * this.stride + this.page(p).addr[m]; }

  /** The entry after id, across a page end. */
  after(id: number): number {
    const p = Math.floor(id / this.stride), k = id % this.stride;
    return k + 1 < this.page(p).n ? id + 1 : (p + 1) * this.stride;
  }

  /** The bits entry id occupies, field by field. */
  describe(id: number): BitField[] {
    const p = Math.floor(id / this.stride), k = id % this.stride;
    const pg = this.page(p);
    const labels = ["code", "lexicon row", "distance class", "distance extra", "entry number"];
    const kinds: BitField["kind"][] = ["code", "raw", "code", "raw", "raw"];
    const out: BitField[] = [];
    let pos = pg.start[k];
    for (let f = 0; f < 5; f++) {
      const len = pg.fields[k * 5 + f];
      if (!len) continue;
      const r = new BitReader(this.text, pos);
      let bits = "";
      for (let i = 0; i < len; i++) bits += r.bit();
      out.push({ kind: kinds[f], label: f === 0 && this.joint && pg.bk[k] >= 0 ? "code + distance class" : labels[f], bits });
      pos += len;
    }
    return out;
  }

  /** The code table entry id was read with: 0 page start, 1 shared, else the previous symbol's own. */
  tableOf(id: number): { index: number; previous: number } {
    const p = Math.floor(id / this.stride), k = id % this.stride;
    if (k === 0) return { index: 0, previous: -1 };
    const prev = this.page(p).sym[k - 1];
    return { index: this.ctxOf[prev], previous: prev };
  }

  /** Bit offset of a page's start within the text section. */
  pageStart(p: number): number { return p * this.pageBits; }

  // ------------------------------------------------------------ chains

  /** Follow links from id to the first entry that names its row. */
  resolve(id: number): { row: number; word: string; hops: number; path: number[]; via: string } {
    const path = [id];
    for (;;) {
      const e = this.entry(id);
      if (e.row !== undefined) return { row: e.row, word: this.words[e.row], hops: path.length - 1, path, via: e.cls };
      id = e.next!;
      path.push(id);
    }
  }

  /** Every occurrence of a lexicon row, from its first-occurrence pointer down the chain. */
  occurrences(row: number): number[] {
    const at: number[] = [];
    const f = this.first[row], s = 2 ** this.wl;
    for (let id = this.linkedId(Math.floor(f / s), f % s); ; ) {
      at.push(id);
      const e = this.entry(id);
      if (e.cls === "end") return at;
      id = e.next!;
    }
  }

  /** Every linked entry's row by one backward pass over all pages: a link points forward, so its target is known first. */
  rowsOfAll(): Int32Array {
    if (this._rows) return this._rows;
    const rows = (this._rows = new Int32Array(this.pages * this.stride).fill(-1));
    for (let p = this.pages - 1; p >= 0; p--) {
      const pg = this.page(p);
      for (let k = pg.n - 1; k >= 0; k--) {
        const kind = this.kindOf(pg.sym[k]);
        if (kind === KIND.direct || kind === KIND.chapter) continue;
        const id = p * this.stride + k;
        rows[id] = pg.row[k] >= 0 ? pg.row[k] : rows[this.linkedId(pg.tp[k], pg.tm[k])];
      }
    }
    return rows;
  }

  /** The spelling of a linked occurrence: the row's usual shape, a capital at a sentence start, or the shape its symbol names. */
  spell(row: number, variant: number, ss: boolean): string {
    const sh = this.shape[row];
    if (sh === 3) return this.words[row];
    const s = variant ? variant - 1 : ss && sh === 0 ? 1 : sh;
    return applyShape(this.stored[row], s);
  }

  // ------------------------------------------------------------ verses

  /** Read the verse starting at entry id. rows (from rowsOfAll) skips the chain walks. */
  readAt(id: number, rows: Int32Array | null = null): { tokens: VerseToken[]; text: string; next: number; boundary: string } {
    const toks: VerseToken[] = [];
    const start = id;
    let flip = false, ss = true, boundary = "end";
    while (id < this.endId) {
      const e = this.entry(id);
      if (e.cls === "mark") {
        if (id === start) { id = this.after(id); continue; }
        boundary = "chapter";
        break;
      }
      const here = id;
      id = this.after(id);
      if (e.cls === "direct") {
        const t = this.directTerms[e.sym];
        if (t === FLIP) { flip = true; continue; }
        const parts = t.split(JOIN);
        parts.forEach((x, j) => {
          if (x === VMARK) { ss = true; return; }
          toks.push({ t: x, linked: false, flip: j ? false : flip, phrase: parts.length > 1, at: here });
          ss = SENTENCE_ENDS.has(x);
        });
        flip = false;
        if (this.endsVerse[e.sym]) { boundary = "verse"; break; }
        continue;
      }
      const r = rows ? { row: rows[here], hops: 0 } : this.resolve(here);
      toks.push({ t: this.spell(r.row, e.variant, ss), at: here, hops: r.hops, linked: true, flip });
      flip = false;
      ss = false;
    }
    let s = "", prev: string | null = null;
    for (const k of toks) {
      if (defaultSpace(prev, k.t) !== k.flip) s += " ";
      s += k.t;
      prev = k.t;
    }
    return { tokens: toks, text: s, next: id, boundary };
  }

  skipVerse(id: number): { next: number; boundary: string } {
    const start = id;
    while (id < this.endId) {
      const e = this.entry(id);
      if (e.cls === "mark" && id !== start) return { next: id, boundary: "chapter" };
      id = this.after(id);
      if (e.cls === "direct" && this.endsVerse[e.sym]) return { next: id, boundary: "verse" };
    }
    return { next: id, boundary: "end" };
  }

  bookOf(id: number): number {
    let lo = 0, hi = this.books.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.books[mid].start <= id) lo = mid; else hi = mid - 1;
    }
    return lo;
  }

  /** Book table, c-1 chapter links, v-1 verse marks. b is 0-based; c and v count from 1. */
  locate(b: number, c: number, v: number): { id: number; chapterHops: number; stepped: number } | null {
    const bk = this.books[b];
    if (!bk || c < 1 || c > bk.nChapters || v < 1) return null;
    let id = bk.start, hops = 0, stepped = 0;
    for (let i = 1; i < c; i++) { id = this.entry(id).next!; hops++; }
    for (let i = 1; i < v; i++) {
      const s = this.skipVerse(id);
      if (s.boundary !== "verse") return null;
      stepped += this.span(id, s.next);
      id = s.next;
    }
    return { id, chapterHops: hops, stepped };
  }

  /** Entries from a up to b. */
  span(a: number, b: number): number {
    let n = 0;
    for (let p = Math.floor(a / this.stride); p < Math.floor(b / this.stride); p++) n += this.page(p).n;
    return n - (a % this.stride) + (b % this.stride);
  }

  /** Place ids (in text order) in their verses: book table, chapter links, then verse marks. */
  refsAt(ids: readonly number[]): { refs: { b: number; c: number; v: number; start: number }[]; hops: number; stepped: number } {
    const refs: { b: number; c: number; v: number; start: number }[] = [];
    let hops = 0, stepped = 0;
    let b = -1, c = 0, chap = 0, chapEnd = -1, v = 0, vStart = 0, vNext = 0;
    for (const id of ids) {
      if (id < vStart) throw new Ylk2Error("refsAt needs ids in text order");
      const nb = this.bookOf(id);
      if (nb !== b || id >= chapEnd) {
        if (nb !== b) { b = nb; c = 1; chap = this.books[b].start; }
        const nCh = this.books[b].nChapters;
        for (;;) {
          // the last chapter of a book ends where the next book starts
          const n = c < nCh ? this.entry(chap).next! : this.books[b + 1]?.start ?? Infinity;
          if (n > id) { chapEnd = n; break; }
          chap = n; c++; hops++;
        }
        v = 1; vStart = chap; vNext = this.skipVerse(chap).next; stepped += this.span(chap, vNext);
      }
      while (vNext <= id) { const s = this.skipVerse(vNext); stepped += this.span(vNext, s.next); vStart = vNext; vNext = s.next; v++; }
      refs.push({ b, c, v, start: vStart });
    }
    return { refs, hops, stepped };
  }

  /** Rows whose word is `key` in any case. */
  rowsOf(key: string): number[] {
    const k = key.toLowerCase();
    let lo = 0, hi = this.stored.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (this.stored[mid].toLowerCase() < k) lo = mid + 1; else hi = mid; }
    const out: number[] = [];
    for (let r = lo; r < this.stored.length && this.stored[r].toLowerCase() === k; r++) out.push(r);
    return out;
  }

  // ------------------------------------------------------------ the whole text

  private all(): void {
    if (this._refs) return;
    const vs: number[] = [], refs: [number, number, number][] = [], counts: number[][] = [];
    this.books.forEach((bk, bi) => {
      let id = bk.start;
      const per: number[] = [];
      for (let c = 1; c <= bk.nChapters; c++) {
        const next = this.entry(id).next!;
        let v = 1;
        for (let q = id; ; v++) {
          vs.push(q); refs.push([bi, c, v]);
          const s = this.skipVerse(q);
          if (s.boundary !== "verse") break;
          q = s.next;
        }
        per.push(v);
        id = next;
      }
      counts.push(per);
    });
    vs.push(this.endId);
    this._verseStart = Float64Array.from(vs);
    this._refs = refs;
    this._chapterVerses = counts;
  }
  get verseStart(): Float64Array { this.all(); return this._verseStart!; }
  get refs(): [number, number, number][] { this.all(); return this._refs!; }
  get chapterVerses(): number[][] { this.all(); return this._chapterVerses!; }
  get verseCount(): number { this.all(); return this._refs!.length; }
  readVerse(vi: number, rows: Int32Array | null = null) { return this.readAt(this.verseStart[vi], rows); }
  verseOf(id: number): number {
    const a = this.verseStart;
    let lo = 0, hi = this.verseCount - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (a[mid] <= id) lo = mid; else hi = mid - 1; }
    return lo;
  }

  /** The whole text, in the form it was encoded from. */
  toText(): string {
    const rows = this.rowsOfAll();
    const texts: string[] = [];
    for (let i = 0; i < this.verseCount; i++) texts.push(this.readVerse(i, rows).text);
    return formatText(this.form, this.books, this.chapterVerses, texts);
  }
}

export function open(bytes: Uint8Array | ArrayBuffer): Ylk2Text {
  return new Ylk2Text(bytes);
}

export function decode(bytes: Uint8Array | ArrayBuffer): string {
  return open(bytes).toText();
}

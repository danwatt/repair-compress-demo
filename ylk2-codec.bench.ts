// Round-trip, search and verse checks for ylk2-codec.ts, then sizes against
// YLK1 (link-codec.ts) on the full KJV.
//
//   npx esbuild ylk2-codec.bench.ts --bundle --platform=node --format=cjs \
//     --outfile=/tmp/ylk2-bench.cjs && node /tmp/ylk2-bench.cjs
import fs from "node:fs";
import { encode as ylk1Encode } from "./link-codec";
import { decode, encode, normalizeText, open, tokenize, type Ylk2Config } from "./ylk2-codec";

let failures = 0;
function check(label: string, ok: boolean, detail = ""): void {
  if (!ok) {
    failures++;
    console.log(`  FAIL ${label}${detail ? " - " + detail : ""}`);
  }
}

const CONFIGS: Partial<Ylk2Config>[] = [
  {},
  { pageBytes: 16 },
  { pageBytes: 64, contexts: 0, phrases: 0, shortcutInterval: 0, caseFold: false },
  { pageBytes: 32, contexts: 3, shortcutInterval: 2 },
  { pageBytes: 16, joint: true },
  { pageBytes: 128, joint: true, caseFold: false, contexts: 0 },
];

const SAMPLES = [
  "the quick brown fox jumps over the lazy dog and the dog barks",
  "In the beginning God created the heaven and the earth.\nAnd the earth was without form, and void.",
  "fox fox Fox FOX fox. fox\nFox's fox' ( fox ) fox!",
  "%And God said, Let there be light: and there was light.@And God saw the light, that it was good.$",
  "%In the beginning God.@The LORD is my shepherd.#The Lord said.@And the LORD God.$%Blessed is the man.#Praise the LORD.$",
  "one",
  "x, y; z! q? r: word",
];

console.log("round trip, search and verses");
for (const sample of SAMPLES) {
  for (const config of CONFIGS) {
    const label = `${JSON.stringify(sample.slice(0, 30))} ${JSON.stringify(config)}`;
    let result;
    try {
      result = encode(sample, config);
    } catch (error) {
      // A text with no search word cannot be linked; that is the one refusal.
      if (!/no search words/.test(String(error))) check(label, false, String(error));
      continue;
    }
    const back = decode(result.bytes);
    check(`${label} round trip`, back === normalizeText(sample), `got ${JSON.stringify(back.slice(0, 80))}`);
    check(`${label} total`, result.bytes.length === result.sizes.total);
    const text = open(result.bytes);
    // every linked occurrence, by walking from the lexicon, matches the reading
    const rows = text.rowsOfAll();
    for (let r = 0; r < text.words.length; r++) {
      for (const id of text.occurrences(r)) check(`${label} occurrence row`, rows[id] === r);
    }
  }
}

// Search finds exactly the case-folded occurrences, in order.
{
  const sample = "%The Lord said.@And the LORD God; lord of lords.@LORD, my lord.$";
  const t = open(encode(sample, { pageBytes: 16 }).bytes);
  const rows = t.rowsOf("lord");
  check("search rows", rows.length === 1, String(rows.length));
  const n = t.occurrences(rows[0]).length;
  check("search count", n === 5, String(n));
}

const kjvPath = "kjv-data.js";
if (!fs.existsSync(kjvPath)) {
  console.log("kjv-data.js missing; run `mise run data` for the KJV comparison");
  process.exit(failures ? 1 : 0);
}
const window: { KJV_TEXT?: string; KJV_BOOKS?: string[]; KJV_SUFFIXES?: string[] } = {};
new Function("window", fs.readFileSync(kjvPath, "utf8"))(window);
if (fs.existsSync("kjv-suffixes.js")) new Function("window", fs.readFileSync("kjv-suffixes.js", "utf8"))(window);
const kjv = window.KJV_TEXT!;
const bookNames = window.KJV_BOOKS!;

console.log(`\nKJV: ${kjv.length.toLocaleString()} characters`);
const runs: [string, Partial<Ylk2Config>][] = [
  ["YLK2 256-byte pages", { pageBytes: 256 }],
  ["YLK2 512-byte pages (default)", {}],
  ["YLK2 1 KB pages", { pageBytes: 1024 }],
  ["YLK2 no case folding", { caseFold: false }],
  ["YLK2 no phrases", { phrases: 0 }],
  ["YLK2 one code table", { contexts: 0 }],
  ["YLK2 distance in the symbol", { joint: true }],
];
for (const [label, config] of runs) {
  const t0 = performance.now();
  const r = encode(kjv, { ...config, bookNames });
  const t1 = performance.now();
  const text = open(r.bytes);
  const back = text.toText();
  const t2 = performance.now();
  check(`${label} round trip`, back === kjv);
  console.log(
    `  ${label.padEnd(32)} ${r.bytes.length.toLocaleString().padStart(10)} bytes` +
    `  text ${r.sizes.text.toLocaleString()}, lexicon ${r.sizes.lexicon.toLocaleString()}, tables ${r.sizes.tables.toLocaleString()}` +
    `  · ${r.stats.pages.toLocaleString()} pages, ${r.stats.bitsPerLinkedEntry.toFixed(2)} bits/linked, ${r.stats.bitsPerDirect.toFixed(2)} bits/direct` +
    `  · encode ${((t1 - t0) / 1000).toFixed(1)} s, decode ${((t2 - t1) / 1000).toFixed(1)} s`,
  );
}

// Verse lookup: John 3:16 by book table, chapter links and verse marks.
{
  const r = encode(kjv, { bookNames });
  const text = open(r.bytes);
  const b = text.books.findIndex((x) => x.code === "JOH");
  const loc = text.locate(b, 3, 16)!;
  const verse = text.readAt(loc.id).text;
  check("John 3:16", verse.startsWith("For God so loved the world"), verse);
  console.log(`  JOH 3:16: ${loc.chapterHops} chapter links, ${loc.stepped} entries stepped; ${verse.slice(0, 60)}…`);
  const tokens = tokenize(verse).length;
  check("John 3:16 tokens", tokens > 20, String(tokens));
}

console.log("\nYLK1 on the same text");
for (const k of [0, 128]) {
  const t0 = performance.now();
  const r = ylk1Encode(kjv, {
    directTermCount: 254, split: false, shortcutInterval: 0, coder: "huffman", contextDirectTerms: k,
    suffixes: window.KJV_SUFFIXES,
  });
  console.log(`  YLK1 K=${String(k).padEnd(27)} ${r.bytes.length.toLocaleString().padStart(10)} bytes  · encode ${((performance.now() - t0) / 1000).toFixed(1)} s`);
}

console.log(failures ? `\n${failures} failures` : "\nall checks passed");
process.exit(failures ? 1 : 0);

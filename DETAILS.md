# RPR1 technical details

This document covers the codec pipeline, container design, algorithm trade-offs, discarded ideas,
and benchmarks. For a project overview and development commands, see [README.md](README.md).

## Pipeline

Each stage is a pure exported function, so you can stop anywhere and look at the intermediate.

```
encode(text)
  tokenize            text      -> string[]        words, punctuation, separators
  buildLexicon        string[]  -> lexicon, ids    terminals in UTF-8 byte order
  repair              ids       -> sequence, rules fold frequent adjacent pairs
  assignSingleBytes   sequence  -> escapeTable     top-N symbols get a one-byte code
  emitStream          sequence  -> Uint8Array      1 byte if < N, else 2
  planLexiconSuffixes lexicon   -> suffix table    endings worth a code of their own
                                                   (re-plans entries every round)
  planLexiconEntries  lexicon   -> per-entry plan  shared prefix + literal + endings
  planLexiconHeaderCodebook     -> header table    repeated (shared, tag) pairs
  planAnchors         positions -> anchor table    where a reader may start
  planThesaurus       word groups -> row groups     synonyms, filtered to the lexicon
  serialize           container -> Uint8Array      header + tables + lexicon + stream

decode(bytes)
  deserialize -> readStream -> expand -> detokenize
```

## Both streams in pseudo-code

Lexicon packing is left out here — both codecs use the same one, and it is covered under
[Suffixes](#suffixes) below. What follows is only how a token reaches the stream and how a reader
gets it back. The two formats put opposite things in a stream slot: RPR1 stores *which token this
is* and leaves the occurrence list to be recomputed; YLK1 stores *how far to the next copy of this
word* and leaves the word itself to be chased down.

### RPR1

```
ENCODE(text):
  tokens = tokenize(text)                  # words, punctuation, separators
  ids    = [row of tok in lexicon for tok in tokens]      # terminals: 0 .. L-1

  # --- Re-Pair: fold frequent adjacent pairs into rules ---
  seq   = ids, as a doubly-linked list
  rules = []                               # rule id L+k -> (left, right)
  index = map (a,b) -> set of positions where a is followed by b
  heap  = max-heap over index sizes

  while len(rules) < maxPairs:
      (a,b) = pop heap until the popped count still matches the index, count >= 2
      if none: break

      # Dry pass: a self-overlapping pair eats its own next occurrence,
      # so "aa" can be taken twice in "aaaaa", not four times.
      real = count of non-overlapping replaceable occurrences of (a,b)
      if real * SYMBOL_BYTES - RULE_BYTES <= 0: continue
          # the pair stays in the index; a later merge can grow it back into contention

      new = L + len(rules)
      for each live occurrence i of (a,b), j = next(i):
          index.remove(prev(i), a); index.remove(b, next(j))
          seq[i] = new; unlink j
          index.add(prev(i), new); index.add(new, next(i))
      rules.append((a,b))

  seq = walk the linked list               # terminals and rule ids, mixed

  # --- escape table: the N hottest symbols get a one-byte code ---
  escape = top-N symbols by frequency in seq       # 2 bytes each in the table, 1 saved per use
  N      = len(escape)                             # the threshold

  # --- byte framing, with no tag bit anywhere ---
  bytes = []
  for id in seq:
      if id in escape: bytes += [ index_of(id) ]                 # one byte, value < N
      else:            bytes += [ (id >> 8) + N, id & 0xFF ]     # two bytes, lead >= N
```

```
DECODE(bytes):
  i = 0
  while i < len(bytes):
      lead = bytes[i++]
      if lead < N: token = escape[lead]
      else:        token = ((lead - N) << 8) | bytes[i++]
      emit expand(token)

expand(id):                                # rule DAG walk, iterative over an explicit stack
  if id < L: yield lexicon[id]
  else: (l,r) = rules[id - L]; expand(l); expand(r)
```

The framing is what sets the id ceiling: the largest addressable token is `(256 - N) * 256 - 1`.
Nothing outside a byte says whether it is a lead or a trailer, which is why the stream can only be
entered at a boundary the anchor table names.

### YLK1

```
ENCODE(text):
  terms   = tokenize(text)
  direct  = the D hottest terms (default 254)   # function words and punctuation: written
                                                # literally, never linked, never searchable
  linked  = [t for t in terms if t not in direct]
  lexicon = the distinct linked words, sorted in UTF-8 byte order

  # --- chains: every occurrence points forward to the next one ---
  for word, positions in occurrences_of(linked):
      firstOccurrence[row(word)] = positions[0]      # the only entry point, kept in the lexicon
      for i, at in enumerate(positions):
          if last:  entries[at] = TERMINAL(row(word))         # the chain end names the word
          else:     entries[at] = DELTA(positions[i+1] - at)
          # with shortcutInterval > 0, every Nth occurrence also carries its row, so a reader
          # that lands mid-chain learns the word without chasing to the end

  # --- write the stream ---
  for term in terms:
      if term in direct:
          write symbol = direct index
      else:
          entry = the next entry
          TERMINAL: write symbol D,   then the row, raw in rowBits
          SHORTCUT: write symbol D+1, then the row, the delta bucket, the delta payload
          DELTA:    varint coder:  write symbol D+1+delta
                    huffman coder: write symbol deltaBucket(delta), then the low bits raw
```

```
DECODE(bytes):
  entries = read the stream               # deltas and terminals; no word appears anywhere

  # Resolve backwards: a word is only named at the end of its chain.
  for i from len(entries)-1 down to 0:
      words[i] = TERMINAL ? lexicon[entries[i].row] : words[i + entries[i].delta]

  merge words back with the direct terms, in stream order

SEARCH(word):
  row = binary-search the lexicon         # a miss is zero occurrences, and the whole answer
  at  = firstOccurrence[row]
  loop: emit at; stop if entries[at] is TERMINAL; at += entries[at].delta
```

Delta zero is impossible — nothing is zero entries away from itself — so the delta range starts at
one and the partition wastes nothing. Bucketing is what makes the Huffman coder practical: the KJV
holds 44,008 distinct delta values but only 21 distinct bit widths, and a bucket is a width split
into four parts, because short gaps dominate inside an octave.

### YLK2

YLK2 (`ylk2-codec.ts`) keeps YLK1's chains and changes how a link is addressed. Its lexicon is its
own (front-coded, Huffman-coded letters, no suffix table), so this block covers it too.

```
ENCODE(text):
  verses  = parse(text)                   # KJV markers % @ # $, or one verse per line
  phrases = merge the most frequent adjacent pair of non-search terms, 64 times
            # never across a search word; a verse mark may end one (". ¶")
  entries = for each verse:
              a CHAPTER MARK if it opens a chapter, else a verse mark: a direct term,
                which a phrase may join to the punctuation ending the verse before
              each token: search word -> a linked slot; else a direct term or phrase
  rows    = search words grouped case-insensitively; each row keeps its usual shape
            # an occurrence spelled otherwise (not explained by a sentence start)
            # uses a link symbol naming its shape: 4 variants x {LINK, END, SHORTCUT}
  for each row's occurrences:  LINK -> next occurrence; last: END(row);
                               every 1000th: SHORTCUT(row) -> next occurrence
  chapter marks: CHAPTER -> the next chapter mark

  # code tables: table 0 for a page's first entry, table 1 shared, and one more for
  # each previous symbol whose own table saves more bits than it costs to store
  # pages: pack entries into fixed pages, none crossing a page end; repeat until the
  # entry sizes (which depend on page distances) and the layout agree
  for each page:
      write n, nLinked                    # w bits each, w = log2(page bytes) + 1
      for each entry:
          write code(symbol) from table[page start ? 0 : context(previous symbol)]
          END or SHORTCUT: write row, raw in rowBits
          LINK, SHORTCUT or CHAPTER:
              d = target page - this page
              write distance class of d (Huffman), then its extra bits
              write the target's number among the linked entries on its page,
                    truncated binary; on the same page, counted from this entry on
  book table: per book, 3-byte code, chapter count, 24-bit id of its first entry
  lexicon: rows front-coded in blocks of 16, letters Huffman coded, then the
           usual shape (2 bits) and the first occurrence as (page, number)
```

```
READ(id = page * 2^w + entry):
  decode page(id) from its start          # the page cache is all the state there is
  LINK: id = page(target page).linked[number]; repeat until END or SHORTCUT names a row

FIND(book, chapter, verse):
  id = book table[book].first
  chapter - 1 times: id = the chapter mark's link
  verse - 1 times: decode forward past the next entry ending in a verse mark
```

A link costs a little more than YLK1's delta, about 11.5 bits for the field against 11.2 for a
delta counted in linked entries, and every page spends 20 bits on its header and leaves its last
few bits unused. On the KJV that is about 22 KB over YLK1 with 128 order-1 tables. What it buys is
that every address is a page: a reader decodes one page per hop, never a run of the stream from
its start, which is the access a ROM of the time gave.

### What each one pays for

| | RPR1 | YLK1 |
|---|---|---|
| A stream slot holds | which token this is | how far to the next copy of this word |
| "what word is here" | free — read the slot | chase the chain to its terminal |
| "where does word X occur" | full scan of the stream | free — the chain *is* the posting list |
| Function words | ordinary tokens, and the first to get one-byte codes | in the stream, unsearchable by design |
| Decode direction | forwards | one backwards pass, then forwards |

## Which pairs earn a rule

The most frequent pair wins, but it still has to pay: a rule costs 4 bytes in section B and earns 2
bytes per replacement, so it is taken only if it will really replace three or more times. *Really* is
the operative word — a self-overlapping pair eats one occurrence per replacement it makes ("aa" can
be taken twice in "aaaaa", not four times), so the count that decides is the one from a dry pass over
the occurrence list, not the index size. A pair that fails stays in the index; later merges around it
can grow it back into contention. This is why `minPairCount` below 3 buys nothing.

Ranking candidates by savings rather than by frequency was tried and lost. Score each pair by what
its symbols really cost in the stream — one byte, not two, for anything the escape table will get to
— and the hot stop-word pairs stop looking worthwhile; the grammar that comes back is 36–45 KB worse
on the KJV. The escape table is chosen *after* Re-Pair and wants short symbols to point at, so
folding the hot pairs feeds it rather than competing with it.

## The N trade-off

A lead byte below `N` indexes the escape table; otherwise a second byte follows and the token is
`((lead - N) << 8) | second`. So the largest addressable id is `(256 - N) * 256 - 1`: every reserved
byte buys one-byte codes at the cost of 256 addresses in the two-byte space, and each escape entry
costs 2 bytes in the table while saving 1 byte per occurrence.

`sweepSingleByteCount(text)` returns the exact total for every N from one Re-Pair run. It does not
re-encode 256 times — with symbol counts sorted descending, the stream is
`2 * symbols - (occurrences the escape table covers)`, so a prefix sum gives all 256 answers at once.
Points where the grammar would no longer fit the shrinking id space come back with `fits: false`.

## Anchors

The stream is self-synchronizing forwards and useless backwards: from a token boundary you can read
on indefinitely, but the boundary belonging to terminal 700,000 cannot be found without walking all
700,000 of them. That is what the cartridge's book table was for, and what this container had no way
to express until `CodecConfig.anchors` was added.

An anchor is three numbers: the **terminal position** it names, a **byte offset** into the stream, and
a **skip count**. The skip is
the part the format forces. A Re-Pair token expands to a whole phrase, so a position the caller cares
about lands wherever it lands inside one — the book anchor for John sits four terminals into its
token — and the reader has to drop those four before the anchored word comes out. Nothing else in the
format moves: `stream[anchor.offset]` is a lead byte because the encoder said so, and `readFrom`
reads normally from there.

The terminal position is what makes the table readable in both directions. Forwards it is not needed
at all — "start at the 43rd book" is an index into the table. Backwards it is the whole point:
`anchorFor` binary-searches it to say which region a position fell in, and a search result is a
position, not a reference. `demo-search.html` is where that matters, and where the cost of *coarse*
anchors shows up: with 66 book entries, placing a hit in its verse means scanning from the book start,
which on a two-word query costs more than the posting lists by two orders of magnitude.

Both columns ascend, so the table stores gaps as varints; 66 book starts cost 375 bytes on the KJV,
and reaching the 43rd of them means reading the 42 in front of it — one small sequential read.
Anchors are data, not a knob: the codec has no idea what a book is, and `planAnchors` will index any
ascending list of token positions. `demo-verse.html` is the reason it exists.

YLK1 carries the same table with the same two-varint shape, but its entries are a **bit** offset and
the **symbol before it**, alongside the same term position. Bits because there are no byte boundaries
in a Huffman stream to point at,
and the preceding symbol because with order-1 tables the reader cannot pick the table for the first
code without knowing what came before — the one piece of decoder state the bits themselves do not
carry. `readAnchored` does the seek and reports what the read cost, which is how `demo-verse.html`
prices a verse in both formats without either of them simulating the other.

## Search

RPR1 stores text and nothing else, so a query is a full scan. What the container does give you is that
a rule is a fixed pair, which makes "does this rule contain a wanted word" decidable once, bottom up,
in a single forward pass over the rule table: `mark[i] = mark(left) | mark(right)`. After that the
stream scan is one table lookup per token, and only the tokens whose mark is non-zero get expanded.

`searchStream` does exactly that and reports what it read. On the KJV that is 116 KB of rule table
plus 781 KB of stream, **whatever the query asks** — the same for a word occurring twice as for one
occurring four thousand times. It takes up to seven terminal-id sets and a set of boundary ids, and
returns the regions where every set appeared, which is the AND a search screen wants.

The comparison this exists for is in `demo-search.html`. YLK1 answers the same query by chasing the
chains, and the chains *are* the posting lists — 5,275 occurrences cost 6.4 KB, because an occurrence
is a delta of a few bits and there is no separate index to read. Then it pays for what the format
leaves out: a position is not a reference, and turning one into the other means scanning from the
nearest anchor. That cost is set by anchor granularity, not by the link format, which is why the page
prices a chapter table beside the book table.

One more asymmetry worth stating: a term whose every spelling is one of YLK1's 254 direct terms is not
in its lexicon and has no chain, so YLK1 cannot search it at all and would have to fall back to the
scan RPR1 does for everything. The patent is explicit that this is the trade — function words "are not
search words" — and it is what buys the stream its size.

### The thesaurus

A double question mark on the Franklin machines asked for synonyms, and the constraint that shapes the
answer is that a thesaurus has to fit beside everything else. `planThesaurus` takes groups as words,
maps them to lexicon rows, and drops what the lexicon does not have — a thesaurus for a corpus can
only usefully hold words that corpus contains. On the KJV that is 239 groups over 602 words in
**1,006 bytes**, which is 0.1% of the container.

The layout is [US 5,551,049](https://patents.google.com/patent/US5551049A/en) (Kaplan and Kay, filed
August 1990), which is the same problem on the same hardware generation. Three ideas, all of which
fall out of already having a lexicon:

- **A word is a number.** The patent wants dense fixed-width identifiers, "slightly less than 2^14" of
  them; a lexicon row already is one. A group member costs a delta, not a string.
- **Length is not stored.** Groups are ordered by size, and a class table gives the count and byte
  length of each size, so a group's length is implied by where it sits. That is a byte per group back.
- **Heads ascend inside a class**, "to enable efficient skipping": a reader looking for a row as the
  head of a group stops as soon as the heads pass it and skips the remainder of the class on the byte
  length the class table carries.

```
varint groupCount
varint classCount
per class:  varint size, varint groups, varint bytes
per group:  varint(head - previousHeadInClass), then size-1 member deltas
```

#### One direction, and what the other one would cost

A relationship is written once, in the group headed by its lowest row. `love → charity` therefore
costs nothing beyond the group, and `charity → love` is not stored anywhere. `lookupSynonyms` reports
both numbers so the asymmetry is visible: `affection` heads its group and an early-exiting scan
reaches it in 113 bytes, while `love` sits inside that group and finding it means reading all 1,006 —
as does proving that a word is in no group at all.

The obvious fix is a reverse index, one sorted (row → group) pair per member. On this table that is
602 pairs at about 1.5 KB, which *more than doubles* the section to save at most 1 KB per query term,
on a device where the query is already reading tens of kilobytes to walk the word list. Storing one
direction is not a compromise here; it is the cheaper answer by a factor of the number of members per
group, and it stays cheaper as long as the thesaurus is small enough to scan.

### Looking a word up

Both codecs pack the word list the same way, front-coded and sorted, which means a lookup is a walk
from the front of the section: there is no index into a list stored as differences from its neighbour.
`lexiconEntrySizes` returns the stored size of every entry so a caller can price that walk — reaching
the `l` words costs about 27 KB on the KJV, and a two-term query pays it twice. The ROM answered this
with a 2,625-byte skip index at `0x0C2A`; neither container here has one.

The same walk is what makes the question-mark expansion nearly free once you have arrived. The words
`love?` wants are the rows immediately after the prefix, in the order they are already being read.

## Suffixes

The lexicon carries a suffix table of `SUFFIX_CODE_COUNT` = 29 codes, fixed at the byte range the
cartridge set aside for endings (0x82–0x9E). It is not a knob — see below for why there is nothing
to tune. This is a storage device for the word list and nothing else — it never touches the token
stream. "testing" keeps its own id; it is simply written as *share four bytes with the previous
entry, then apply the -ing code* instead of spelling out `ing`. Drop the table entirely and the
stream, the grammar and every id stay byte-for-byte identical; only the lexicon grows.

Logically, each entry has `shared · tag · [literal bytes] · [code bytes]`, where the low two bits of
the tag pick how the ending is spelled:

```
mode 0  literal       tag = length << 2       "begat"      share 0, add "begat"
mode 1  code only     tag = code << 2 | 1     "begetting"  share 6, apply -ing
mode 2  literal+code  tag = length << 2 | 2   "gnarling"   share 0, add "gnarl", apply -ing
mode 3  code chain    tag = code << 2 | 3     "Aramitess"  share 4, apply -ites, then -s
```

### Header codebook

The `(shared, tag)` pair itself repeats heavily across a large lexicon: many neighbouring words
share the same number of bytes and leave the same literal length or suffix operation. A small
encoder-selected codebook stores the hottest pairs once and writes them as one-byte indices.

If the table has `K` entries, each lexicon entry starts with one varint. A value below `K` is a
codebook index. Any other value is `shared + K`, followed by the raw tag varint. The offset makes
the paths unambiguous without spending an escape byte:

```
head < K    shared, tag = header_table[head]
head >= K   shared = head - K; tag = read_varint()
```

`planLexiconHeaderCodebook` tries every `K` up to 127 and includes the cost of the table and of raw
fallbacks, so it picks the exact smallest representation. The 127-entry ceiling keeps every table
index to one byte. This is encoder-only optimization; the reader adds one comparison and either a
two-field lookup or one subtraction.

On the full KJV, it picks 117 pairs and reduces the lexicon from 49,213 to 39,485 bytes. The complete
container falls from 968,187 to 958,460 bytes: 9,727 bytes saved after the extra one-byte table-count
field is included.

Mode 1 is the one that pays: the code rides inside the varint that would otherwise have held a
length, so a coded ending costs *nothing at all* — "begetting" after "begetteth" is two bytes.
A table of up to 32 endings keeps that tag in one byte, so all 29 codes are free to use.

### The shared prefix is a ceiling, not an obligation

Taking every byte the neighbour offers is the cheapest way to *spell an entry out*, but it can bury
the ending a code would have paid for. "Harness" follows "Harnepher", so it shares "Harn" and is
left with "ess" — no code covers that, so three bytes. Hand the "n" back and what is left is "ness",
which does have a code: two bytes. `planLexiconEntries` scores every ending at the deepest prefix it
can keep rather than only against the leftovers of maximal sharing, and writes whichever spelling is
smaller. Nothing in the format moves — a smaller `shared` is one the reader already accepted.

Candidates come from the text rather than a hardcoded list, and they are not confined to what
maximal sharing left over either, for the same reason: `planLexiconSuffixes` scores an ending at the
deepest prefix it survives with, not only against the leftovers.

Worth 693 bytes on the KJV — 229 from letting entries under-share against the table they already
had, and 464 more once the table itself is chosen knowing they can. Endings earn codes that were
previously invisible, because the tails that would have justified them were hidden inside shared
prefixes.

Nothing here has to be a word. The prefix comes from the neighbouring entry, not from a lexicon
lookup, so "waters" codes happily off "water…" whether or not "water" appears in the text — the
restriction the earlier token-level splitter needed is gone.

### Chained codes

Endings compose. "Aramitess" follows "Aram" in the sorted list, so the best a single code can do is
`-s` with "ites" spelled out — five bytes for the entry. `-ites` then `-s` spells nothing: mode 3
puts the first code in the tag where mode 1 would have put it, and each further code is one byte,
so the entry is three. The high bit of a code byte says another follows, which is free while the
table stays under 128 codes, so a chain is any length rather than exactly two.

What limits chains is the sort, not the format. `-ing` then `-s` almost never fires, because if
"blessing" is in the text at all it sorts immediately before "blessings" and hands over the whole
stem for free — one code, two bytes, already cheaper than any chain. A chain only pays where the
*intermediate* form is missing, which is why chained entries are mostly proper nouns and rare
derivations: "Aramitess" without "Aramites", "Anakims" without "Anakim". Against a table picked one
code at a time, 641 entries chained, for 942 bytes:

| chain length | entries | running total saved |
| --- | ---: | ---: |
| 2 codes | 530 | 728 |
| 3 codes | 92 | 891 |
| 4 codes | 17 | 938 |
| 5 codes | 2 | 942 |

### One table, chosen for the entries that will use it

Those numbers are what chains are worth when the table was picked without knowing they exist, which
was the arrangement until the planner was turned inside out. `planLexiconSuffixes` used to score
every candidate up front against a fixed idea of each entry's cost, then bookkeep an exclusive
assignment so `ing`, `ng` and `g` did not all bill the same word. It now takes one code per round and
**re-plans the entire lexicon** against the codes already taken, so a candidate is scored on what it
saves *given* them. The exclusivity bookkeeping disappears: once `ing` is taken, the entries it
covers are already cheap, so `ng` scores low without anyone having to arrange it.

Two things fall out of scoring against a real plan. A candidate can be priced as a *chain link*
rather than only as a final ending — the planning pass hands back `links[p]`, the fewest codes that
cover a word from byte `p` on, so a code landing at `p` is known to finish the entry in
`1 + links[p + len]` codes. And a code no longer has to be some word's whole tail; it only has to be
a piece that a chain can reach the end from.

The table it picks is visibly different — shorter, more composable, `tion` and `ite` and bare `e`,
`i`, `m`, `o`, `r` in place of `ites`, `ers`, `ment`, `nce`:

```
one code at a time   ing ed th s st er ah ness on ly 's ites ite es y le el n se en us nce ment …
chosen against plans ing ed th s st er ah ness ite on ly 's e t tion en le i y r el m an us o …
```

Worth 1,341 bytes, and chained entries go from 641 to 2,225 — the codes now compose on purpose. It
costs about 0.6s on the KJV: 29 rounds, each re-planning 13,773 entries. A brute-force version of
the same idea (exact forward search over a shortlist, 291 full evaluations) found only 606 bytes and
took four times as long, because a shortlist scored the old way never surfaces the composable codes.

Each pick is confirmed against the exact plan and dropped if it did not actually pay, so the table
still cannot cost bytes — the worst case is no codes and one byte of header.

#### Looking further ahead than one code

Round-to-round greedy cannot see a pair of codes that only pays *as* a pair — the second half of a
chain nobody has a use for yet. That turns out to be worth nothing, and the reason it cannot be worth
much is worth writing down.

Two codes can only interact through a chain. Everywhere else their gains are additive and so are
their table costs, so if neither pays alone the pair cannot pay either. That confines the search to
codes sitting *back to back* in some word with the existing table finishing the rest — enumerable per
entry, and cheap once pieces are integer ids and entries already costing three bytes or fewer are
skipped: 22,000–34,000 distinct pairs per round, in about 10ms.

Across every round, at most one of those pairs ever beat what greedy takes in two rounds, and only in
the last slots, once the strong single codes are gone. The gain is bounded by the entries *only* the
pair can serve, and that set is always small next to what any decent single code still serves. It is
not that the table saturates — even at 29 codes only 62% of entries can be finished by the table at
all — it is that "pays only as a pair" and "pays a lot" are close to mutually exclusive.

Measured against the objective as it stood before the header codebook, lookahead found one pair
(`war` + `d`) and 30 bytes. Against the objective *with* the codebook it finds `m` + `ent`, wins that
round, and ends 6 bytes worse than plain greedy — a local win that costs more later. The codebook
had already bought what the pair was selling: a cheap header for exactly the short chained entries
these pairs create. Not shipped.

### Why the base is always the neighbour

Letting an entry front-code against any *earlier* entry, paying a back-reference for the ones whose
sorted neighbour is a poor match, was tried and lost. In a sorted list the neighbour is already the
best prefix match there is: for `j < i`, `LCP(w_j, w_i) = min(LCP(w_k-1, w_k))` over `k` in `(j, i]`,
so reaching further back can only lower the shared count, never raise it. Sorting *is* the maximum
spanning tree over prefix sharing; a reference has nothing better to point at.

That leaves only the case above — a shorter prefix that uncovers a coded ending — and a reference is
the expensive way to buy it. Measured on the KJV with a back-reference mode added (distance in a
fourth tag mode, nearest qualifying base found with a monotonic stack over the adjacent-LCP array),
34 entries took one, for 36 bytes. Under-sharing against the neighbour reaches the same entries for
no reference byte and no format change, is worth 229 bytes on the same table, and once it is in
place the back-reference is taken **zero** times. The idea is subsumed, not merely beaten.

### Why there is no prefix table

The mirror of the suffix table — codes for `un`, `re`, `over`, the heads that get spelled out — is
the obvious next move, and it cannot work. Not "does not pay on this corpus": cannot, on any input.

Every word starting with `H` is one contiguous block of a sorted list, so inside that block every
adjacent pair already shares at least `|H|` bytes and gets the head for free. Exactly one entry per
head — the first in the block — ever has to spell it out, and a code saves that entry at most `|H|`
bytes. The table entry that names `H` costs `varint(|H|) + |H|`, which is at least `|H| + 1`. The
saving is bounded below the cost by construction, one byte short, for every head, always.

The measurement lands exactly where the proof says. Across the KJV's 13,773 entries, 6,511 have a
head worth naming and the best of them saves 8 bytes against a table entry costing 9. At every
budget from 16 codes to 128, the greedy planner chooses **none**.

The asymmetry is the sort, not the language: sorting *collects* common heads and *scatters* common
tails, which is precisely what leaves tails worth a table and heads not. Reversing it confirms the
direction is the right one — reverse every word by code point, sort that, and the same two planners
now share tails with the neighbour and build a table of heads:

| lexicon order | shared with neighbour | table of | lexicon | table | sum |
| --- | --- | --- | ---: | ---: | ---: |
| sorted (today) | heads | tails — `ing ed th s st er…` | 51,488 | 94 | **51,582** |
| reverse-sorted | tails | heads — `oc s er ed hS w sid…` | 60,986 | 84 | 61,070 |

English shares far more head than tail, so the mirror costs 9,488 bytes. Both halves of the design
are pulling the same direction, which is why only one of them gets a table.

### Why the table size is not a knob

Measured on the full KJV (`kjv-data.js`, 4,137,743 bytes, N=85), back when it was one:

| S | total | lexicon | table | entries coded | codes chosen |
| --- | --- | --- | --- | --- | --- |
| 0 | 984,830 | 65,942 | 0 | 0 | — |
| 5 | 977,937 | 59,034 | 15 | 4,117 | ing th ed s st |
| 10 | 975,507 | 56,587 | 32 | 5,708 | + ness ah er on 's |
| 20 | 972,640 | 53,695 | 57 | 8,225 | + ly es d t y r te le el n |
| **29** | **971,163** | **52,189** | **86** | **9,308** | + se en us nce ment e an im sh |
| 80 | 971,023 | 51,881 | 254 | 9,190 | 80 of 80 used |
| 255 | 970,425 | 50,970 | 567 | 10,000 | only 175 ever earn one |

Raising S has no downside to trade off against: a candidate is only taken when its measured saving
clears the bytes it costs the table, and `planLexiconSuffixes` stops as soon as none is left that
does, so the worst case is an empty table and one byte of header. A knob whose every setting is
weakly better than the one below it is not a knob, so the whole 0x82–0x9E range is simply taken.

The curve is flat past there anyway: 29 is within 740 bytes of what 255 codes buy on four megabytes
of input, and only 175 codes ever earn their place at all.

## Deviations from the cartridge

- **Tokenizer.** Runs of whitespace that are not a single space become explicit tokens, and an empty
  token means "these two touch". Round-trips arbitrary text exactly, including newlines and Unicode
  — with two intentional exceptions, both matching the English-grammar assumption the ROM made (it
  only ever had to reproduce the KJV, which formats punctuation and structure consistently):
  closing punctuation (`,.;:!?`) always sits flush against whatever precedes it — a source space
  before one of these marks is not preserved, though a space after it still round-trips exactly —
  and the structure markers `%$#@{}` (see `build-kjv-data.js`) are always flush on *both* sides, no
  assumed space either direction.
- **Escape table.** Filled purely by frequency. The original biased toward stop words, plausibly so
  the search code could skip them cheaply.
- **Suffix rules.** Same budget as the ROM — 29 codes, the size of its 0x82–0x9E range — but derived
  from the corpus by measured savings and written into the container. The ROM implemented its
  suffixes in code rather than as a table, so its set was fixed at build time and the same for every
  text, and it spent real byte values on them where this spends two bits of a length varint. Codes
  here also chain, which the ROM's one-ending-per-word scheme had no way to express.
- **No skip list.** Front coding makes lexicon lookup a sequential walk. The ROM answered that with
  a 2,625-byte index at `0x0C2A`; decoding here materializes the whole word list up front instead.
  The *stream* index the ROM must also have had is now here, as the anchor table above — generic
  positions rather than books, but the same job.
- **Structure markers.** `%` `$` `#` `@` `{` `}` were reserved terminals for book/chapter/verse
  boundaries. Nothing here reserves them; they are ordinary tokens if they appear — which is how
  `kjv-data.js` uses `%` `$` `#` `@` to mark book/chapter/verse boundaries in place of newlines and
  verse numbers (see `build-kjv-data.js`). `{` `}` (subheadings, e.g. Psalm titles) go unused: this
  `kjv.csv` has no subheading rows to place them around.
- **No memory banking.** Ids are flat, with no 32 KB blocks or `0x0150` headers to skip.

## Ideas worth trying

- Re-plan incrementally. A round only changes entries whose word contains the new code, so the 29
  full passes over the lexicon are mostly recomputing entries that cannot have moved.
- Reserve a second escape range for 3-byte tokens to see whether a bigger grammar pays for itself.

## Benchmarks

Full KJV, 4,137,743 bytes in, 85 single-byte codes, 29 suffix codes.

| # | Version                                                 |       Total | Lexicon | Suffix table |   Rules | Escape |  Stream | Header |
|---|---------------------------------------------------------|------------:|--------:|-------------:|--------:|-------:|--------:|-------:|
| 1 | No lexicon encoding, suffix markers in the stream       |   1,012,726 |  84,047 |            — | 111,108 |    210 | 817,347 |     14 |
| 2 | Front-coded lexicon, suffix markers still in the stream |     983,026 |  57,804 |            — | 107,700 |    210 | 817,298 |     14 |
| 3 | Suffix codes moved into the lexicon                     |     971,163 |  52,189 |           86 | 118,840 |    170 | 799,863 |     15 |
| 4 | Entries may under-share to reach a code                 |     970,470 |  51,488 |           94 | 118,840 |    170 | 799,863 |     15 |
| 5 | Chained suffix codes                                    |     969,528 |  50,546 |           94 | 118,840 |    170 | 799,863 |     15 |
| 6 | Table and entry plans chosen together                   |     968,187 |  49,213 |           86 | 118,840 |    170 | 799,863 |     15 |
| 7 | Lexicon-header codebook                                 | **958,460** |  39,485 |           86 | 118,840 |    170 | 799,863 |     15 |
| 8 | Anchor table, header grown to hold its count            |     958,462 |  39,485 |           86 | 118,840 |    170 | 799,863 |     18 |

Row 8 is the same container with an empty anchor table: two bytes for the entry count, which is all
the addition costs a caller that does not want one. The 66 book anchors `build-kjv-preencoded.ts`
writes bring `kjv-preencoded.js` to 958,837 bytes, and the 239-group thesaurus takes it to 959,843.

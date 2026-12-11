// The split-screen cut (ADR 0199 point 4): one rule, for every harness, applied where a read becomes
// rows. A screen split in two by a separator glyph (`│`, `┃`) painted in the same display column on
// every row of a contiguous top section, blank rows and rule rows included, is a split: the agent on the
// left, a panel on the right. A panel may end above the input: the rows under it may follow only if
// cutting them loses nothing but blanks or a bare horizontal rule. Every row is cut at that column before a reader, the Surface or a compare sees it, so a box
// whose rules run into the panel is read as a box, and the panel's live values are no part of a
// compare.
//
// Never when the top section's rows all carry a box-drawing glyph at column 0: that is a box filling the
// pane, not a split. Never when they are all blank left of the separator: that is a box with a margin. The
// leftmost such column is the cut, so a cut read cuts to itself again (the bridge cuts its read, and
// the readers it hands the rows to run the same cut).
//
// Readers only: the bridge's reads (the Send Protocol, the Surface, the clear, the stop, the asks, a
// held send's look, a report's shape) and the phone's probes of a pane (its draft, its status lines).
// The mirror a person sees stays whole, on the phone (harness/index.ts buildBlocks, with its dialog
// cards and the dialog guard that re-derives them) and in every other client, which draws
// `GET /api/pane` as it comes: the cut is never on the wire.
//
// Pure, no harness name.
import { parseAnsi } from "../ansi";
import { lineText, splitLines, type StyledLine } from "../blocks";
import { cropLine, cropText } from "../column-range";
import { graphemeSegmenter } from "../env";
import { PURE_HORIZONTAL_RULE_GLYPH_CLASS } from "../rule-glyphs";
import { displayWidth } from "../text-width";

const SEPARATORS: ReadonlySet<string> = new Set(["│", "┃"]);
/** A box-drawing glyph (U+2500 to U+257F) in column 0. */
const BOX_AT_COLUMN_0 = /^[─-╿]/u;
/** Fewer rows than this are no screen to call split: a short read says nothing about a layout. */
const MIN_ROWS = 3;
/** A row of nothing but horizontal rule glyphs. */
const HORIZONTAL_RULE = new RegExp(`^[${PURE_HORIZONTAL_RULE_GLYPH_CLASS}]+$`, "u");

/** The display columns of a row that hold a separator glyph. */
function separatorColumns(text: string): Set<number> {
  const out = new Set<number>();
  const segmenter = graphemeSegmenter();
  const clusters = segmenter === null ? Array.from(text) : Array.from(segmenter.segment(text), (s) => s.segment);
  let column = 0;
  for (const cluster of clusters) {
    if (SEPARATORS.has(cluster)) out.add(column);
    column += displayWidth(cluster);
  }
  return out;
}

/**
 * The display column a split screen is cut at, or null when the rows are no split. The read's trailing
 * empty rows (the empty row after a final line feed) are no rows of the screen and are left out.
 */
export function splitColumn(lines: readonly StyledLine[]): number | null {
  const texts = lines.map(lineText);
  let end = texts.length;
  while (end > 0 && texts[end - 1] === "") end--;
  if (end < MIN_ROWS) return null;
  const rows = texts.slice(0, end);
  // The top row names every candidate, so most screens (no separator there) end here, before any other
  // row is measured. The rest are measured lazily: a row's columns are read only while a candidate runs.
  const first = separatorColumns(rows[0] ?? "");
  const candidates = [...first].filter((column) => column > 0).toSorted((a, b) => a - b);
  if (candidates.length === 0) return null;
  const measured: Set<number>[] = [first];
  const columnsAt = (index: number): Set<number> => (measured[index] ??= separatorColumns(rows[index] ?? ""));
  for (const column of candidates) {
    let splitEnd = 1;
    while (splitEnd < rows.length && columnsAt(splitEnd).has(column)) splitEnd++;
    if (splitEnd < MIN_ROWS) continue;
    const top = rows.slice(0, splitEnd);
    if (top.every((text) => BOX_AT_COLUMN_0.test(text)) || top.every((text) => cropText(text, column).trim() === "")) return null;
    const footer = rows.slice(splitEnd);
    if (footer.every((text) => HORIZONTAL_RULE.test(text.trim()) || text.slice(cropText(text, column).length).trim() === "")) return column;
  }
  return null;
}

/** The rows a reader reads: cut at the split's column when the screen is split, else as they are.
 *  `column` is the cut, or null when nothing was cut. */
export function cutSplit(lines: StyledLine[]): { rows: StyledLine[]; column: number | null } {
  const column = splitColumn(lines);
  return column === null ? { rows: lines, column } : { rows: lines.map((line) => cropLine(line, column)), column };
}

/** A pane read as the rows a reader reads: parsed, split into rows, and cut at a split. */
export function readRows(raw: string): StyledLine[] {
  return cutSplit(splitLines(parseAnsi(raw))).rows;
}

/**
 * OCR Editor — document model
 *
 * Pure data types and functions for reviewing and correcting OCR results
 * (blocks -> lines -> words, each with a bounding box and a confidence).
 *
 * All coordinates are pixels of the page raster that was recognised
 * (origin top-left, y grows downwards), exactly as Tesseract reports them.
 * Every edit operation returns a new page object and never mutates its input.
 */

/** Bounding box in raster pixels (origin top-left) */
export interface BBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** What a recognition area holds */
export type AreaType = 'text' | 'table' | 'picture';

export const AREA_TYPES: readonly AreaType[] = ['text', 'table', 'picture'];

export interface OcrEdWord {
  id: string;
  text: string;
  /** 0-100 */
  confidence: number;
  bbox: BBox;
  /** True once a person typed or confirmed this word */
  edited?: boolean;
}

export interface OcrEdLine {
  id: string;
  bbox: BBox;
  words: OcrEdWord[];
  /** Paragraph index inside the block (lines of one paragraph share it) */
  para: number;
}

export interface OcrEdBlock {
  id: string;
  type: AreaType;
  bbox: BBox;
  lines: OcrEdLine[];
}

/** A user-drawn recognition area (before recognition) */
export interface OcrEdArea {
  id: string;
  type: AreaType;
  bbox: BBox;
}

export interface OcrEdPage {
  /** Raster width in pixels */
  width: number;
  /** Raster height in pixels */
  height: number;
  /** Blocks in reading order */
  blocks: OcrEdBlock[];
  verified: boolean;
}

/** Reference to one word inside a page */
export interface WordRef {
  blockId: string;
  lineId: string;
  wordId: string;
  text: string;
  confidence: number;
  bbox: BBox;
}

/** Loose shape of what tesseract.js returns in `result.data` */
export interface TesseractLikeWord {
  text?: string;
  confidence?: number;
  bbox?: Partial<BBox> | null;
}
export interface TesseractLikeLine {
  words?: TesseractLikeWord[] | null;
  bbox?: Partial<BBox> | null;
}
export interface TesseractLikeParagraph {
  lines?: TesseractLikeLine[] | null;
}
export interface TesseractLikeBlock {
  paragraphs?: TesseractLikeParagraph[] | null;
  bbox?: Partial<BBox> | null;
}
export interface TesseractLikeData {
  blocks?: TesseractLikeBlock[] | null;
  /** Flat word list (older tesseract.js versions) */
  words?: TesseractLikeWord[] | null;
  text?: string;
}

export const DEFAULT_CONFIDENCE_THRESHOLD = 70;

// ---------------------------------------------------------------------------
// Ids
// ---------------------------------------------------------------------------

let idCounter = 0;

/** Unique id for blocks, lines, words and areas */
export function newOcrId(prefix: string): string {
  idCounter += 1;
  return `${prefix}${idCounter.toString(36)}`;
}

// ---------------------------------------------------------------------------
// Geometry helpers
// ---------------------------------------------------------------------------

export function normalizeBBox(b: BBox): BBox {
  return {
    x0: Math.min(b.x0, b.x1),
    y0: Math.min(b.y0, b.y1),
    x1: Math.max(b.x0, b.x1),
    y1: Math.max(b.y0, b.y1),
  };
}

export function clampBBox(b: BBox, width: number, height: number): BBox {
  const n = normalizeBBox(b);
  return {
    x0: Math.max(0, Math.min(width, n.x0)),
    y0: Math.max(0, Math.min(height, n.y0)),
    x1: Math.max(0, Math.min(width, n.x1)),
    y1: Math.max(0, Math.min(height, n.y1)),
  };
}

export function unionBBox(boxes: BBox[]): BBox {
  if (boxes.length === 0) return { x0: 0, y0: 0, x1: 0, y1: 0 };
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const b of boxes) {
    if (b.x0 < x0) x0 = b.x0;
    if (b.y0 < y0) y0 = b.y0;
    if (b.x1 > x1) x1 = b.x1;
    if (b.y1 > y1) y1 = b.y1;
  }
  return { x0, y0, x1, y1 };
}

export function bboxContainsPoint(b: BBox, x: number, y: number): boolean {
  return x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1;
}

function centerInside(inner: BBox, outer: BBox): boolean {
  return bboxContainsPoint(outer, (inner.x0 + inner.x1) / 2, (inner.y0 + inner.y1) / 2);
}

function toBBox(raw: Partial<BBox> | null | undefined, dx: number, dy: number): BBox | null {
  if (!raw) return null;
  const { x0, y0, x1, y1 } = raw;
  if (![x0, y0, x1, y1].every(v => typeof v === 'number' && Number.isFinite(v))) return null;
  return normalizeBBox({
    x0: (x0 as number) + dx,
    y0: (y0 as number) + dy,
    x1: (x1 as number) + dx,
    y1: (y1 as number) + dy,
  });
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function clampConfidence(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

// ---------------------------------------------------------------------------
// Building the model from a Tesseract result
// ---------------------------------------------------------------------------

export interface BuildBlocksOptions {
  /** Added to every x coordinate (for a cropped region recognised on its own) */
  offsetX?: number;
  /** Added to every y coordinate */
  offsetY?: number;
  /** Area type given to every block (default 'text') */
  type?: AreaType;
}

function buildWord(raw: TesseractLikeWord, dx: number, dy: number): OcrEdWord | null {
  const text = (raw.text || '').replace(/\s+/g, ' ').trim();
  const bbox = toBBox(raw.bbox, dx, dy);
  if (!text || !bbox) return null;
  return { id: newOcrId('w'), text, confidence: clampConfidence(raw.confidence), bbox };
}

/**
 * Group loose words into lines by vertical position (used when the result has
 * no block tree, and for table rows).
 */
export function groupWordsIntoRows<T extends { bbox: BBox }>(words: T[]): T[][] {
  if (words.length === 0) return [];
  const heights = words.map(w => w.bbox.y1 - w.bbox.y0);
  const tolerance = Math.max(1, median(heights) * 0.5);
  const sorted = [...words].sort(
    (a, b) => (a.bbox.y0 + a.bbox.y1) / 2 - (b.bbox.y0 + b.bbox.y1) / 2
  );

  const rows: Array<{ center: number; items: T[] }> = [];
  for (const word of sorted) {
    const cy = (word.bbox.y0 + word.bbox.y1) / 2;
    const row = rows[rows.length - 1];
    if (row && Math.abs(cy - row.center) <= tolerance) {
      row.items.push(word);
      row.center += (cy - row.center) / row.items.length;
    } else {
      rows.push({ center: cy, items: [word] });
    }
  }
  return rows.map(r => r.items.sort((a, b) => a.bbox.x0 - b.bbox.x0));
}

/**
 * Convert a Tesseract result into editor blocks (blocks -> lines -> words).
 * Empty words, lines and blocks are dropped. When the block tree is missing the
 * flat word list is grouped into lines of a single block.
 */
export function buildBlocksFromTesseract(
  data: TesseractLikeData | null | undefined,
  options: BuildBlocksOptions = {}
): OcrEdBlock[] {
  const dx = options.offsetX || 0;
  const dy = options.offsetY || 0;
  const type = options.type || 'text';
  const blocks: OcrEdBlock[] = [];
  if (!data) return blocks;

  const rawBlocks = Array.isArray(data.blocks) ? data.blocks : [];
  for (const rawBlock of rawBlocks) {
    const lines: OcrEdLine[] = [];
    let para = 0;
    for (const paragraph of rawBlock?.paragraphs || []) {
      let added = false;
      for (const rawLine of paragraph?.lines || []) {
        const words = (rawLine?.words || [])
          .map(w => buildWord(w, dx, dy))
          .filter((w): w is OcrEdWord => w !== null);
        if (words.length === 0) continue;
        lines.push({
          id: newOcrId('l'),
          bbox: unionBBox(words.map(w => w.bbox)),
          words,
          para,
        });
        added = true;
      }
      if (added) para += 1;
    }
    if (lines.length === 0) continue;
    blocks.push({
      id: newOcrId('b'),
      type,
      bbox: unionBBox(lines.map(l => l.bbox)),
      lines,
    });
  }

  if (blocks.length === 0 && Array.isArray(data.words) && data.words.length > 0) {
    const words = data.words
      .map(w => buildWord(w, dx, dy))
      .filter((w): w is OcrEdWord => w !== null);
    const lines: OcrEdLine[] = groupWordsIntoRows(words).map(row => ({
      id: newOcrId('l'),
      bbox: unionBBox(row.map(w => w.bbox)),
      words: row,
      para: 0,
    }));
    if (lines.length > 0) {
      blocks.push({
        id: newOcrId('b'),
        type,
        bbox: unionBBox(lines.map(l => l.bbox)),
        lines,
      });
    }
  }

  return blocks;
}

/** Build a whole page model from a full-page Tesseract result */
export function buildPageModel(
  data: TesseractLikeData | null | undefined,
  size: { width: number; height: number },
  options: BuildBlocksOptions = {}
): OcrEdPage {
  return {
    width: size.width,
    height: size.height,
    blocks: buildBlocksFromTesseract(data, options),
    verified: false,
  };
}

export function createEmptyPage(size: { width: number; height: number }): OcrEdPage {
  return { width: size.width, height: size.height, blocks: [], verified: false };
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/** Every word of the page in reading order (picture areas hold none) */
export function listWords(page: OcrEdPage): WordRef[] {
  const refs: WordRef[] = [];
  for (const block of page.blocks) {
    if (block.type === 'picture') continue;
    for (const line of block.lines) {
      for (const word of line.words) {
        refs.push({
          blockId: block.id,
          lineId: line.id,
          wordId: word.id,
          text: word.text,
          confidence: word.confidence,
          bbox: word.bbox,
        });
      }
    }
  }
  return refs;
}

/** Words whose confidence is below the threshold, in reading order */
export function listLowConfidenceWords(
  page: OcrEdPage,
  threshold: number = DEFAULT_CONFIDENCE_THRESHOLD
): WordRef[] {
  return listWords(page).filter(w => w.confidence < threshold);
}

/**
 * The low-confidence word that follows `currentWordId` (wraps around).
 * `direction` -1 walks backwards. Returns null when there is none.
 */
export function nextLowConfidenceWord(
  page: OcrEdPage,
  threshold: number,
  currentWordId?: string | null,
  direction: 1 | -1 = 1
): WordRef | null {
  const low = listLowConfidenceWords(page, threshold);
  if (low.length === 0) return null;
  if (!currentWordId) return direction === 1 ? low[0] : low[low.length - 1];

  const idx = low.findIndex(w => w.wordId === currentWordId);
  if (idx >= 0) return low[(idx + direction + low.length) % low.length];

  // The current word is not low-confidence: continue from its reading position.
  const all = listWords(page);
  const pos = all.findIndex(w => w.wordId === currentWordId);
  if (pos < 0) return direction === 1 ? low[0] : low[low.length - 1];
  const lowIds = new Set(low.map(w => w.wordId));
  for (let step = 1; step <= all.length; step++) {
    const candidate = all[(pos + direction * step + all.length * step) % all.length];
    if (lowIds.has(candidate.wordId)) return candidate;
  }
  return null;
}

export function findWord(page: OcrEdPage, wordId: string): WordRef | null {
  return listWords(page).find(w => w.wordId === wordId) || null;
}

export function findLine(
  page: OcrEdPage,
  lineId: string
): { block: OcrEdBlock; line: OcrEdLine } | null {
  for (const block of page.blocks) {
    const line = block.lines.find(l => l.id === lineId);
    if (line) return { block, line };
  }
  return null;
}

export interface PageStats {
  blocks: number;
  lines: number;
  words: number;
  lowConfidence: number;
  /** Mean word confidence (0-100), 0 when the page has no words */
  meanConfidence: number;
}

export function getPageStats(
  page: OcrEdPage,
  threshold: number = DEFAULT_CONFIDENCE_THRESHOLD
): PageStats {
  const words = listWords(page);
  const sum = words.reduce((acc, w) => acc + w.confidence, 0);
  return {
    blocks: page.blocks.length,
    lines: page.blocks.reduce((acc, b) => acc + b.lines.length, 0),
    words: words.length,
    lowConfidence: words.filter(w => w.confidence < threshold).length,
    meanConfidence: words.length ? Math.round(sum / words.length) : 0,
  };
}

// ---------------------------------------------------------------------------
// Text reconstruction
// ---------------------------------------------------------------------------

const CJK_RE = /[\u3001-\u303F\u3040-\u30FF\u31F0-\u31FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;
const RTL_RE = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;

export function isRtlText(text: string): boolean {
  return RTL_RE.test(text);
}

/** Join text pieces with spaces, except between two CJK characters */
export function joinTextPieces(pieces: string[]): string {
  let out = '';
  for (const piece of pieces) {
    if (!piece) continue;
    if (out) {
      const prev = out[out.length - 1];
      const next = piece[0];
      if (!(CJK_RE.test(prev) && CJK_RE.test(next))) out += ' ';
    }
    out += piece;
  }
  return out;
}

export function getLineText(line: OcrEdLine): string {
  return joinTextPieces(line.words.map(w => w.text));
}

/**
 * Character range of each word inside `getLineText(line)`, so a UI can select
 * a word inside the line's text field.
 */
export function getWordRangesInLine(
  line: OcrEdLine
): Array<{ wordId: string; start: number; end: number }> {
  const ranges: Array<{ wordId: string; start: number; end: number }> = [];
  let out = '';
  for (const word of line.words) {
    if (!word.text) continue;
    if (out) {
      const prev = out[out.length - 1];
      if (!(CJK_RE.test(prev) && CJK_RE.test(word.text[0]))) out += ' ';
    }
    ranges.push({ wordId: word.id, start: out.length, end: out.length + word.text.length });
    out += word.text;
  }
  return ranges;
}

/** Paragraphs of a text block: the lines of each paragraph joined into one string */
export function getBlockParagraphs(block: OcrEdBlock): string[] {
  if (block.type === 'picture') return [];
  const paragraphs: string[][] = [];
  let currentPara: number | null = null;
  for (const line of block.lines) {
    const text = getLineText(line);
    if (!text) continue;
    if (currentPara === null || line.para !== currentPara) {
      paragraphs.push([]);
      currentPara = line.para;
    }
    paragraphs[paragraphs.length - 1].push(text);
  }
  return paragraphs.map(joinTextPieces);
}

/** Plain text of a block: one line per text line; tables as tab-separated rows */
export function getBlockText(block: OcrEdBlock): string {
  if (block.type === 'picture') return '';
  if (block.type === 'table') {
    return blockToTable(block)
      .map(row => row.join('\t'))
      .join('\n');
  }
  return block.lines
    .map(getLineText)
    .filter(Boolean)
    .join('\n');
}

/** Plain text of a page in reading order; blocks are separated by a blank line */
export function getPageText(page: OcrEdPage): string {
  return page.blocks
    .map(getBlockText)
    .filter(Boolean)
    .join('\n\n');
}

// ---------------------------------------------------------------------------
// Edit operations (immutable)
// ---------------------------------------------------------------------------

function rebuildLine(line: OcrEdLine, words: OcrEdWord[], keepBBox = false): OcrEdLine {
  return {
    ...line,
    words,
    bbox: keepBBox || words.length === 0 ? line.bbox : unionBBox(words.map(w => w.bbox)),
  };
}

function rebuildBlock(block: OcrEdBlock, lines: OcrEdLine[]): OcrEdBlock {
  return {
    ...block,
    lines,
    bbox: lines.length === 0 ? block.bbox : unionBBox(lines.map(l => l.bbox)),
  };
}

/** Drop text/table blocks that have no lines left (picture areas are kept) */
function pruneBlocks(blocks: OcrEdBlock[]): OcrEdBlock[] {
  return blocks.filter(b => b.type === 'picture' || b.lines.length > 0);
}

function mapLines(
  page: OcrEdPage,
  fn: (line: OcrEdLine, block: OcrEdBlock) => OcrEdLine | null
): OcrEdPage {
  let changed = false;
  const blocks = page.blocks.map(block => {
    let blockChanged = false;
    const lines: OcrEdLine[] = [];
    for (const line of block.lines) {
      const next = fn(line, block);
      if (next !== line) blockChanged = true;
      if (next) lines.push(next);
    }
    if (!blockChanged) return block;
    changed = true;
    return rebuildBlock(block, lines);
  });
  return changed ? { ...page, blocks: pruneBlocks(blocks) } : page;
}

/**
 * Replace the text of one word. The corrected word counts as fully confident.
 * An empty text removes the word (and its line/block when they become empty).
 */
export function replaceWordText(page: OcrEdPage, wordId: string, text: string): OcrEdPage {
  const clean = text.replace(/\s+/g, ' ').trim();
  return mapLines(page, line => {
    const idx = line.words.findIndex(w => w.id === wordId);
    if (idx < 0) return line;
    if (!clean) {
      const words = line.words.filter(w => w.id !== wordId);
      return words.length ? rebuildLine(line, words) : null;
    }
    const words = line.words.map(w =>
      w.id === wordId ? { ...w, text: clean, confidence: 100, edited: true } : w
    );
    return rebuildLine(line, words, true);
  });
}

/** Mark a word as checked and correct without changing its text */
export function confirmWord(page: OcrEdPage, wordId: string): OcrEdPage {
  return mapLines(page, line => {
    if (!line.words.some(w => w.id === wordId)) return line;
    return rebuildLine(
      line,
      line.words.map(w => (w.id === wordId ? { ...w, confidence: 100, edited: true } : w)),
      true
    );
  });
}

export function deleteWord(page: OcrEdPage, wordId: string): OcrEdPage {
  return replaceWordText(page, wordId, '');
}

/**
 * Spread tokens across a line box in proportion to their length, with one
 * character-width gap between neighbours. Right-to-left text starts at the right edge.
 */
export function splitLineIntoWordBoxes(bbox: BBox, tokens: string[], rtl = false): BBox[] {
  if (tokens.length === 0) return [];
  const lengths = tokens.map(t => Math.max(1, Array.from(t).length));
  const units = lengths.reduce((a, b) => a + b, 0) + (tokens.length - 1);
  const unit = (bbox.x1 - bbox.x0) / units;
  const boxes: BBox[] = [];
  let cursor = 0;
  for (const len of lengths) {
    const start = cursor * unit;
    const end = (cursor + len) * unit;
    boxes.push(
      rtl
        ? { x0: bbox.x1 - end, y0: bbox.y0, x1: bbox.x1 - start, y1: bbox.y1 }
        : { x0: bbox.x0 + start, y0: bbox.y0, x1: bbox.x0 + end, y1: bbox.y1 }
    );
    cursor += len + 1;
  }
  return boxes;
}

/**
 * Replace the whole text of a line.
 * - Same number of words: boxes are kept, only changed words are marked as corrected.
 * - Different number of words: the words are re-split proportionally across the line box.
 * - Empty text: the line is removed.
 */
export function replaceLineText(page: OcrEdPage, lineId: string, text: string): OcrEdPage {
  const tokens = text.split(/\s+/).filter(Boolean);
  return mapLines(page, line => {
    if (line.id !== lineId) return line;
    if (tokens.length === 0) return null;
    if (getLineText(line) === tokens.join(' ')) return line;

    if (tokens.length === line.words.length) {
      const words = line.words.map((w, i) =>
        w.text === tokens[i] ? w : { ...w, text: tokens[i], confidence: 100, edited: true }
      );
      return rebuildLine(line, words, true);
    }

    const boxes = splitLineIntoWordBoxes(line.bbox, tokens, isRtlText(text));
    const words: OcrEdWord[] = tokens.map((token, i) => ({
      id: newOcrId('w'),
      text: token,
      confidence: 100,
      bbox: boxes[i],
      edited: true,
    }));
    return rebuildLine(line, words, true);
  });
}

export function deleteLine(page: OcrEdPage, lineId: string): OcrEdPage {
  return mapLines(page, line => (line.id === lineId ? null : line));
}

/** Remove a block (for example scanner noise recognised as text) */
export function deleteBlock(page: OcrEdPage, blockId: string): OcrEdPage {
  if (!page.blocks.some(b => b.id === blockId)) return page;
  return { ...page, blocks: page.blocks.filter(b => b.id !== blockId) };
}

/** Change what a block is treated as on export (text / table / picture-ignore) */
export function setBlockType(page: OcrEdPage, blockId: string, type: AreaType): OcrEdPage {
  if (!page.blocks.some(b => b.id === blockId && b.type !== type)) return page;
  return {
    ...page,
    blocks: page.blocks.map(b => (b.id === blockId ? { ...b, type } : b)),
  };
}

export function setPageVerified(page: OcrEdPage, verified: boolean): OcrEdPage {
  return page.verified === verified ? page : { ...page, verified };
}

/**
 * Insert a block into a reading-order list: before the first block that starts
 * below it, or that shares its row and starts to its right. Existing order
 * (Tesseract's own reading order, which handles columns) is left untouched.
 */
export function insertBlockInReadingOrder(blocks: OcrEdBlock[], block: OcrEdBlock): OcrEdBlock[] {
  const cy = (block.bbox.y0 + block.bbox.y1) / 2;
  const idx = blocks.findIndex(other => {
    if (other.bbox.y0 > cy) return true;
    const overlap =
      Math.min(other.bbox.y1, block.bbox.y1) - Math.max(other.bbox.y0, block.bbox.y0);
    const minHeight = Math.min(
      other.bbox.y1 - other.bbox.y0,
      block.bbox.y1 - block.bbox.y0
    );
    return minHeight > 0 && overlap > minHeight * 0.5 && other.bbox.x0 > block.bbox.x0;
  });
  if (idx < 0) return [...blocks, block];
  return [...blocks.slice(0, idx), block, ...blocks.slice(idx)];
}

/**
 * Merge the recognition result of one region into a page.
 * Everything whose centre lies inside the region is replaced: old words there
 * are removed, then the new blocks are inserted in reading order with the given
 * area type. A 'picture' region only removes text and leaves an ignore marker.
 */
export function mergeRegionResult(
  page: OcrEdPage,
  region: BBox,
  type: AreaType,
  newBlocks: OcrEdBlock[]
): OcrEdPage {
  const area = normalizeBBox(region);

  const kept: OcrEdBlock[] = [];
  for (const block of page.blocks) {
    if (block.type === 'picture' && block.lines.length === 0) {
      if (!centerInside(block.bbox, area)) kept.push(block);
      continue;
    }
    let blockChanged = false;
    const lines: OcrEdLine[] = [];
    for (const line of block.lines) {
      const words = line.words.filter(w => !centerInside(w.bbox, area));
      if (words.length === line.words.length) {
        lines.push(line);
        continue;
      }
      blockChanged = true;
      if (words.length > 0) lines.push(rebuildLine(line, words));
    }
    if (!blockChanged) kept.push(block);
    else if (lines.length > 0) kept.push(rebuildBlock(block, lines));
  }

  let blocks = kept;
  if (type === 'picture') {
    blocks = insertBlockInReadingOrder(blocks, {
      id: newOcrId('b'),
      type: 'picture',
      bbox: area,
      lines: [],
    });
  } else {
    for (const block of newBlocks) {
      if (block.lines.length === 0) continue;
      blocks = insertBlockInReadingOrder(blocks, { ...block, type });
    }
  }

  return { ...page, blocks, verified: false };
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

export interface TableColumn {
  x0: number;
  x1: number;
}

/**
 * Infer table columns from word x-positions: the horizontal extents of all words
 * are merged, and every gap wider than `minGap` separates two columns.
 * `minGap` defaults to the median word height (wider than a normal word space).
 */
export function clusterTableColumns(
  words: Array<{ bbox: BBox }>,
  minGap?: number
): TableColumn[] {
  if (words.length === 0) return [];
  const gap = minGap ?? Math.max(2, median(words.map(w => w.bbox.y1 - w.bbox.y0)));
  const spans = words
    .map(w => ({ x0: w.bbox.x0, x1: w.bbox.x1 }))
    .sort((a, b) => a.x0 - b.x0);

  const columns: TableColumn[] = [{ ...spans[0] }];
  for (let i = 1; i < spans.length; i++) {
    const last = columns[columns.length - 1];
    if (spans[i].x0 - last.x1 > gap) {
      columns.push({ ...spans[i] });
    } else if (spans[i].x1 > last.x1) {
      last.x1 = spans[i].x1;
    }
  }
  return columns;
}

/** Rows and cells of a set of words (rows by vertical position, columns by gaps) */
export function wordsToTable(
  words: Array<{ text: string; bbox: BBox }>,
  minGap?: number
): string[][] {
  const usable = words.filter(w => w.text.trim());
  if (usable.length === 0) return [];
  const columns = clusterTableColumns(usable, minGap);

  const columnOf = (word: { bbox: BBox }): number => {
    const cx = (word.bbox.x0 + word.bbox.x1) / 2;
    let best = 0;
    let bestDist = Infinity;
    columns.forEach((col, i) => {
      const dist = cx < col.x0 ? col.x0 - cx : cx > col.x1 ? cx - col.x1 : 0;
      if (dist < bestDist) {
        bestDist = dist;
        best = i;
      }
    });
    return best;
  };

  return groupWordsIntoRows(usable).map(row => {
    const cells: string[][] = columns.map(() => []);
    for (const word of row) cells[columnOf(word)].push(word.text);
    return cells.map(joinTextPieces);
  });
}

export function blockToTable(block: OcrEdBlock, minGap?: number): string[][] {
  return wordsToTable(block.lines.flatMap(l => l.words), minGap);
}

/** Tables of every block typed 'table' on the page, in reading order */
export function getPageTables(page: OcrEdPage): string[][][] {
  return page.blocks
    .filter(b => b.type === 'table')
    .map(b => blockToTable(b))
    .filter(rows => rows.length > 0);
}

// ---------------------------------------------------------------------------
// Image analysis helpers (pure, used for pre-processing)
// ---------------------------------------------------------------------------

/** Otsu threshold (0-255) of a 256-bin luminance histogram */
export function otsuThreshold(histogram: ArrayLike<number>): number {
  let total = 0;
  let sumAll = 0;
  for (let i = 0; i < 256; i++) {
    total += histogram[i] || 0;
    sumAll += i * (histogram[i] || 0);
  }
  if (total === 0) return 128;

  let sumBack = 0;
  let weightBack = 0;
  let best = 128;
  let bestVariance = -1;
  for (let t = 0; t < 256; t++) {
    weightBack += histogram[t] || 0;
    if (weightBack === 0) continue;
    const weightFore = total - weightBack;
    if (weightFore === 0) break;
    sumBack += t * (histogram[t] || 0);
    const meanBack = sumBack / weightBack;
    const meanFore = (sumAll - sumBack) / weightFore;
    const variance = weightBack * weightFore * (meanBack - meanFore) ** 2;
    if (variance > bestVariance) {
      bestVariance = variance;
      best = t;
    }
  }
  return best;
}

/**
 * Estimate the skew of text lines in a binary image with projection profiles.
 * `dark[y * width + x]` is non-zero for ink pixels.
 * Returns the angle in degrees by which the text lines are rotated clockwise
 * (lines running down towards the right are positive); rotate the image by the
 * negative of it to straighten the page. Returns 0 when there is too little ink.
 */
export function estimateSkewAngle(
  dark: ArrayLike<number>,
  width: number,
  height: number,
  options: { maxAngle?: number; step?: number; maxSamples?: number } = {}
): number {
  const maxAngle = options.maxAngle ?? 10;
  const coarseStep = options.step ?? 0.5;
  const maxSamples = options.maxSamples ?? 40000;

  let count = 0;
  for (let i = 0; i < width * height; i++) if (dark[i]) count++;
  if (count < 50) return 0;

  const stride = Math.max(1, Math.floor(count / maxSamples));
  const xs: number[] = [];
  const ys: number[] = [];
  let seen = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!dark[y * width + x]) continue;
      if (seen % stride === 0) {
        xs.push(x - width / 2);
        ys.push(y - height / 2);
      }
      seen++;
    }
  }

  const bins = Math.ceil(Math.hypot(width, height)) + 2;
  const half = bins / 2;
  const profile = new Float64Array(bins);

  const score = (degrees: number): number => {
    const rad = (degrees * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    profile.fill(0);
    for (let i = 0; i < xs.length; i++) {
      const r = Math.round(ys[i] * cos - xs[i] * sin + half);
      if (r >= 0 && r < bins) profile[r] += 1;
    }
    let sum = 0;
    for (let i = 0; i < bins; i++) sum += profile[i] * profile[i];
    return sum;
  };

  const search = (from: number, to: number, step: number): number => {
    let best = 0;
    let bestScore = -1;
    for (let a = from; a <= to + 1e-9; a += step) {
      const s = score(a);
      if (s > bestScore || (s === bestScore && Math.abs(a) < Math.abs(best))) {
        bestScore = s;
        best = a;
      }
    }
    return best;
  };

  const coarse = search(-maxAngle, maxAngle, coarseStep);
  const fine = search(coarse - coarseStep, coarse + coarseStep, 0.1);
  const rounded = Math.round(fine * 10) / 10;
  return Object.is(rounded, -0) ? 0 : rounded;
}

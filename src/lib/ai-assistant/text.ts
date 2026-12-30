/**
 * AI Assistant - text utilities
 *
 * Local page text extraction (pdf.js), sentence splitting, tokenising and
 * chunking. Everything except `extractPdfPages` / `renderPageThumbnail` is
 * pure and has no browser dependencies.
 */

export interface PageText {
  /** 1-based page number */
  page: number;
  text: string;
}

export interface TextChunk {
  id: number;
  /** 1-based page number the chunk comes from */
  page: number;
  text: string;
}

export interface PageSentence {
  page: number;
  /** Position of the sentence in the whole document (0-based) */
  index: number;
  text: string;
}

/** Shape of a pdf.js text item (only the fields used here). */
export interface PdfTextItemLike {
  str?: string;
  hasEOL?: boolean;
  transform?: number[];
  height?: number;
}

/** Collapse runs of spaces and trim each line, keeping paragraph breaks. */
export function normalizeWhitespace(text: string): string {
  return text
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Join pdf.js text items into readable text: a new line when the item says
 * so or when the baseline moves, a blank line for a larger vertical gap.
 */
export function textItemsToString(items: readonly PdfTextItemLike[]): string {
  let out = '';
  let lastY: number | null = null;
  let lastHeight = 0;
  for (const item of items) {
    if (typeof item.str !== 'string') continue;
    const y = item.transform ? item.transform[5] : null;
    const height = item.height || lastHeight || 10;
    if (out && lastY !== null && y !== null && !out.endsWith('\n')) {
      const dy = Math.abs(y - lastY);
      if (dy > height * 1.8) out += '\n\n';
      else if (dy > height * 0.5) out += '\n';
      else if (item.str && !out.endsWith(' ') && !item.str.startsWith(' ')) out += ' ';
    }
    out += item.str;
    if (item.hasEOL) out += '\n';
    if (y !== null && item.str.trim()) {
      lastY = y;
      lastHeight = height;
    }
  }
  // Re-join words hyphenated across a line break ("docu-\nment").
  return normalizeWhitespace(out.replace(/(\p{L})-\n(\p{Ll})/gu, '$1$2'));
}

const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'no', 'nos', 'vs', 'etc', 'inc', 'ltd', 'co', 'corp',
  'fig', 'eg', 'ie', 'e.g', 'i.e', 'art', 'sec', 'cl', 'para', 'pp', 'p', 'vol', 'approx', 'dept', 'est',
  'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec', 'm/s', 'rs', 'pvt',
]);

/**
 * Split text into sentences. Handles common abbreviations, decimals, CJK
 * full stops and treats line breaks after headings / list items as boundaries.
 */
export function splitSentences(text: string): string[] {
  const sentences: string[] = [];
  const blocks = text.split(/\n{2,}|\n(?=\s*(?:[-*\u2022]|\d+[.)])\s)/);
  for (const block of blocks) {
    const flat = block.replace(/\s*\n\s*/g, ' ').trim();
    if (!flat) continue;
    let start = 0;
    for (let i = 0; i < flat.length; i++) {
      const ch = flat[i];
      const cjkStop = ch === '\u3002' || ch === '\uff01' || ch === '\uff1f';
      if (!cjkStop && ch !== '.' && ch !== '!' && ch !== '?') continue;
      if (!cjkStop) {
        // swallow closing quotes / brackets and repeated punctuation
        let j = i + 1;
        while (j < flat.length && /[.!?"'\u201d\u2019)\]]/.test(flat[j])) j++;
        const next = flat[j];
        if (next !== undefined && next !== ' ') continue; // "3.14", "example.com"
        const after = flat.slice(j).trimStart();
        if (ch === '.') {
          const word = flat.slice(start, i).split(/\s+/).pop() ?? '';
          const bare = word.toLowerCase().replace(/^[("'\u201c]+/, '');
          if (ABBREVIATIONS.has(bare) || /^[A-Za-z]$/.test(bare) || /^\d+$/.test(bare) && /^\d/.test(after)) continue;
          if (after && /^[a-z]/.test(after)) continue;
        }
        i = j - 1;
      }
      const sentence = flat.slice(start, i + 1).trim();
      if (sentence) sentences.push(sentence);
      start = i + 1;
    }
    const rest = flat.slice(start).trim();
    if (rest) sentences.push(rest);
  }
  return sentences;
}

/** Sentences of every page, tagged with their page number. */
export function pageSentences(pages: readonly PageText[]): PageSentence[] {
  const out: PageSentence[] = [];
  for (const page of pages) {
    for (const text of splitSentences(page.text)) {
      out.push({ page: page.page, index: out.length, text });
    }
  }
  return out;
}

export const STOPWORDS: ReadonlySet<string> = new Set(
  (
    'a an the and or but if then else of to in on at by for with from into onto about as is are was were be been being ' +
    'this that these those it its he she they them his her their our your you we i me my mine us not no nor so than too very ' +
    'can could should would may might must shall will do does did done have has had having there here where when what which who ' +
    'whom whose why how all any both each few more most other some such only own same also just over under again further once ' +
    'between during before after above below up down out off per via where says say said find tell show me please'
  ).split(' ')
);

/**
 * Lower-case word tokens. Latin words are lightly stemmed (plural / -ing / -ed)
 * so "payments" matches "payment"; CJK text is split into single characters.
 */
export function tokenize(text: string, opts: { keepStopwords?: boolean } = {}): string[] {
  const tokens: string[] = [];
  const matches = text.toLowerCase().match(/[\p{L}\p{N}]+(?:[.,'\u2019/-][\p{L}\p{N}]+)*/gu);
  if (!matches) return tokens;
  for (const raw of matches) {
    if (/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(raw)) {
      for (const ch of raw) if (/[\p{L}\p{N}]/u.test(ch)) tokens.push(ch);
      continue;
    }
    if (!opts.keepStopwords && STOPWORDS.has(raw)) continue;
    tokens.push(stem(raw));
  }
  return tokens;
}

export function stem(word: string): string {
  if (word.length <= 3 || /\d/.test(word)) return word;
  if (word.endsWith("'s") || word.endsWith('\u2019s')) word = word.slice(0, -2);
  if (word.endsWith('ies') && word.length > 4) return word.slice(0, -3) + 'y';
  if (word.endsWith('sses')) return word.slice(0, -2);
  if (word.endsWith('ing') && word.length > 5) return word.slice(0, -3);
  if (word.endsWith('ed') && word.length > 4) return word.slice(0, -2);
  if (word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us') && !word.endsWith('is')) return word.slice(0, -1);
  return word;
}

/**
 * Split every page into chunks of at most `maxChars`, breaking on sentence
 * boundaries, with a small sentence overlap between consecutive chunks.
 */
export function chunkPages(
  pages: readonly PageText[],
  opts: { maxChars?: number; overlapSentences?: number } = {}
): TextChunk[] {
  const maxChars = Math.max(200, opts.maxChars ?? 1200);
  const overlap = Math.max(0, opts.overlapSentences ?? 1);
  const chunks: TextChunk[] = [];
  for (const page of pages) {
    const sentences = splitSentences(page.text).flatMap((s) => hardWrap(s, maxChars));
    let current: string[] = [];
    let length = 0;
    const flush = () => {
      if (current.length === 0) return;
      chunks.push({ id: chunks.length, page: page.page, text: current.join(' ') });
    };
    for (const sentence of sentences) {
      if (length + sentence.length + 1 > maxChars && current.length > 0) {
        flush();
        current = overlap > 0 ? current.slice(-overlap).filter((s) => s.length < maxChars / 3) : [];
        length = current.reduce((n, s) => n + s.length + 1, 0);
      }
      current.push(sentence);
      length += sentence.length + 1;
    }
    flush();
  }
  return chunks;
}

/** Break an over-long "sentence" (tables, OCR runs) at word boundaries. */
function hardWrap(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const parts: string[] = [];
  let rest = text;
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf(' ', maxChars);
    if (cut < maxChars / 2) cut = maxChars;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

export function totalCharacters(pages: readonly PageText[]): number {
  return pages.reduce((n, p) => n + p.text.length, 0);
}

/* ------------------------------------------------------------------ */
/* pdf.js (browser only)                                               */
/* ------------------------------------------------------------------ */

export interface LoadedPdfText {
  pages: PageText[];
  pageCount: number;
  /** Render one page to a PNG data URL of the given CSS width. */
  renderThumbnail: (page: number, width?: number) => Promise<string>;
  destroy: () => void;
}

/** Extract the text of every page locally with pdf.js. */
export async function extractPdfPages(
  file: File,
  onProgress?: (done: number, total: number) => void,
  shouldCancel?: () => boolean
): Promise<LoadedPdfText> {
  const { loadPdfjs } = await import('@/lib/pdf/loader');
  const pdfjs = await loadPdfjs();
  const data = new Uint8Array(await file.arrayBuffer());
  const doc = await pdfjs.getDocument({ data }).promise;
  const pages: PageText[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    if (shouldCancel?.()) break;
    const page = await doc.getPage(n);
    const content = await page.getTextContent();
    pages.push({ page: n, text: textItemsToString(content.items as PdfTextItemLike[]) });
    page.cleanup();
    onProgress?.(n, doc.numPages);
  }
  return {
    pages,
    pageCount: doc.numPages,
    renderThumbnail: async (pageNumber, width = 480) => {
      const page = await doc.getPage(pageNumber);
      const base = page.getViewport({ scale: 1 });
      const dpr = Math.min(2, typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1);
      const viewport = page.getViewport({ scale: (width / base.width) * dpr });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas is not available');
      await page.render({ canvasContext: ctx, viewport }).promise;
      const url = canvas.toDataURL('image/png');
      canvas.width = 0;
      canvas.height = 0;
      return url;
    },
    destroy: () => {
      void doc.destroy();
    },
  };
}

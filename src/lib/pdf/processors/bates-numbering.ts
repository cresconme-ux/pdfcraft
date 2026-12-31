/**
 * Bates Numbering Processor
 *
 * Stamps a sequential identifier (prefix + zero-padded number + suffix) on
 * every selected page of one or more PDFs, as used for legal discovery,
 * tender submissions and document control. The sequence either runs
 * continuously across all files or restarts for each file.
 *
 * The stamp is positioned in displayed page space: it honours the page's
 * /Rotate entry and its /CropBox, so "top right" is the top right corner of
 * what a viewer actually shows.
 */

import type { PDFPage } from 'pdf-lib';
import type { ProcessOutput, ProgressCallback } from '@/types/pdf';
import { PDFErrorCode, ERROR_CODE_CATEGORY } from '@/types/pdf';
import { loadPdfLib } from '../loader';
import { drawMarked } from '../marked-streams';

export type BatesPosition =
  | 'top-left'
  | 'top-center'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-center'
  | 'bottom-right';

export const BATES_POSITIONS: BatesPosition[] = [
  'top-left',
  'top-center',
  'top-right',
  'bottom-left',
  'bottom-center',
  'bottom-right',
];

export const BATES_MIN_DIGITS = 3;
export const BATES_MAX_DIGITS = 15;

export interface BatesNumberingOptions {
  prefix: string;
  suffix: string;
  /** Minimum number of digits, zero padded (3-15). */
  digits: number;
  startNumber: number;
  increment: number;
  position: BatesPosition;
  /** Distance from the left/right page edge, in points. */
  marginX: number;
  /** Distance from the top/bottom page edge, in points. */
  marginY: number;
  fontSize: number;
  /** Hex colour, e.g. #000000 */
  color: string;
  /** Optional second line printed under the Bates number, e.g. CONFIDENTIAL. */
  secondLine: string;
  /** true: one sequence across all files. false: restart at startNumber for each file. */
  continuous: boolean;
  /** Name each output file after its Bates range, e.g. ABC000001-ABC000024.pdf */
  renameToRange: boolean;
  /** Page range per input file ("all", "", "1-5, 8", "3-"). Missing entries mean all pages. */
  pageRanges: string[];
}

export const DEFAULT_BATES_OPTIONS: BatesNumberingOptions = {
  prefix: '',
  suffix: '',
  digits: 6,
  startNumber: 1,
  increment: 1,
  position: 'bottom-right',
  marginX: 36,
  marginY: 28,
  fontSize: 10,
  color: '#000000',
  secondLine: '',
  continuous: true,
  renameToRange: false,
  pageRanges: [],
};

export interface BatesFilePlan {
  /** Bates number (numeric part) for each stamped page, in page order. */
  numbers: number[];
  firstNumber: number | null;
  lastNumber: number | null;
}

export interface BatesIndexEntry {
  /** Name of the uploaded file. */
  sourceName: string;
  /** Name of the produced file. */
  outputName: string;
  /** First Bates identifier in the file, '' when no page was stamped. */
  firstBates: string;
  lastBates: string;
  /** Total pages in the file. */
  pageCount: number;
  /** Pages that received a Bates number. */
  stampedPages: number;
}

/** Keep digits within the supported range. */
export function clampDigits(digits: number): number {
  if (!Number.isFinite(digits)) return DEFAULT_BATES_OPTIONS.digits;
  return Math.min(BATES_MAX_DIGITS, Math.max(BATES_MIN_DIGITS, Math.round(digits)));
}

/** prefix + zero padded number + suffix. Numbers longer than `digits` are never truncated. */
export function formatBatesNumber(
  value: number,
  options: Pick<BatesNumberingOptions, 'prefix' | 'suffix' | 'digits'>
): string {
  const digits = clampDigits(options.digits);
  const n = Math.max(0, Math.floor(value));
  return `${options.prefix ?? ''}${String(n).padStart(digits, '0')}${options.suffix ?? ''}`;
}

/**
 * Parse a page range into sorted, unique, zero-based page indices.
 * Accepts "all" / "" (every page), single pages, "a-b", open ranges
 * ("5-" / "-3") and comma or semicolon separated combinations.
 * Throws on anything it cannot understand or that falls outside the document.
 */
export function parseBatesPageRange(range: string | undefined, totalPages: number): number[] {
  const text = (range ?? '').trim().toLowerCase();
  if (text === '' || text === 'all' || text === '*') {
    return Array.from({ length: totalPages }, (_, i) => i);
  }
  const picked = new Set<number>();
  for (const rawPart of text.split(/[,;]/)) {
    const part = rawPart.trim();
    if (!part) continue;
    const match = /^(\d*)\s*(-)?\s*(\d*)$/.exec(part);
    if (!match || (match[1] === '' && match[3] === '')) {
      throw new Error(`Cannot read page range "${rawPart.trim()}".`);
    }
    const hasDash = Boolean(match[2]);
    const from = match[1] === '' ? 1 : parseInt(match[1], 10);
    const to = hasDash ? (match[3] === '' ? totalPages : parseInt(match[3], 10)) : from;
    if (from < 1 || to < 1 || from > totalPages || to > totalPages) {
      throw new Error(`Page range "${part}" is outside the document (1-${totalPages}).`);
    }
    if (from > to) throw new Error(`Page range "${part}" runs backwards.`);
    for (let p = from; p <= to; p++) picked.add(p - 1);
  }
  return Array.from(picked).sort((a, b) => a - b);
}

/**
 * Work out which number each stamped page gets.
 * `stampedCounts[i]` is how many pages of file i are stamped.
 */
export function planBatesSequence(
  stampedCounts: number[],
  options: Pick<BatesNumberingOptions, 'startNumber' | 'increment' | 'continuous'>
): BatesFilePlan[] {
  const start = Math.max(0, Math.floor(options.startNumber || 0));
  const step = Math.max(1, Math.floor(options.increment || 1));
  let next = start;
  return stampedCounts.map(count => {
    if (!options.continuous) next = start;
    const numbers: number[] = [];
    for (let i = 0; i < count; i++) {
      numbers.push(next);
      next += step;
    }
    return {
      numbers,
      firstNumber: numbers.length ? numbers[0] : null,
      lastNumber: numbers.length ? numbers[numbers.length - 1] : null,
    };
  });
}

/** Strip characters that are not allowed in file names on Windows, macOS or Android. */
export function sanitizeBatesFileName(name: string): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[ .]+|[ .]+$/g, '');
  return cleaned || 'document';
}

/** Output file name for one input file. */
export function buildBatesOutputName(
  sourceName: string,
  firstBates: string,
  lastBates: string,
  renameToRange: boolean
): string {
  const base = sourceName.replace(/\.pdf$/i, '');
  if (renameToRange && firstBates) {
    const range = firstBates === lastBates ? firstBates : `${firstBates}-${lastBates}`;
    return `${sanitizeBatesFileName(range)}.pdf`;
  }
  return `${sanitizeBatesFileName(base)}_bates.pdf`;
}

/** Make names unique (case-insensitively) by appending " (2)", " (3)", ... */
export function dedupeFileNames(names: string[]): string[] {
  const seen = new Map<string, number>();
  return names.map(name => {
    const key = name.toLowerCase();
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    if (count === 1) return name;
    const dot = name.lastIndexOf('.');
    const candidate = dot > 0 ? `${name.slice(0, dot)} (${count})${name.slice(dot)}` : `${name} (${count})`;
    seen.set(candidate.toLowerCase(), 1);
    return candidate;
  });
}

function csvCell(value: string | number): string {
  let text = String(value);
  // Stop spreadsheet programs from running a cell as a formula
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** CSV index log: one row per file. */
export function buildBatesCsv(entries: BatesIndexEntry[]): string {
  const rows = [
    ['File name', 'Output file', 'First Bates', 'Last Bates', 'Page count', 'Stamped pages'],
    ...entries.map(e => [e.sourceName, e.outputName, e.firstBates, e.lastBates, e.pageCount, e.stampedPages]),
  ];
  return rows.map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

export function parseHexColor(hex: string): { r: number; g: number; b: number } {
  const match = /^#?([0-9a-f]{6})$/i.exec((hex || '').trim());
  if (!match) return { r: 0, g: 0, b: 0 };
  const value = parseInt(match[1], 16);
  return { r: ((value >> 16) & 255) / 255, g: ((value >> 8) & 255) / 255, b: (value & 255) / 255 };
}

export interface BatesLinePlacement {
  text: string;
  /** Baseline start in unrotated page space. */
  x: number;
  y: number;
  /** Counter-clockwise angle that keeps the text upright on screen. */
  angle: number;
}

/**
 * Where each stamp line goes. Works in displayed coordinates (what the viewer
 * shows after /CropBox and /Rotate) and maps the result back to page space.
 */
export function layoutBatesStamp(
  box: { x: number; y: number; width: number; height: number },
  rotation: number,
  lines: { text: string; width: number }[],
  options: Pick<BatesNumberingOptions, 'position' | 'marginX' | 'marginY' | 'fontSize'>
): BatesLinePlacement[] {
  const quarterTurns = ((Math.round(rotation / 90) % 4) + 4) % 4;
  const turned = quarterTurns % 2 === 1;
  const viewWidth = turned ? box.height : box.width;
  const viewHeight = turned ? box.width : box.height;

  // Displayed coordinates (origin bottom-left) -> unrotated page space
  const [a, b, c, d, e, f] =
    quarterTurns === 1 ? [0, 1, -1, 0, box.x + box.width, box.y]
    : quarterTurns === 2 ? [-1, 0, 0, -1, box.x + box.width, box.y + box.height]
    : quarterTurns === 3 ? [0, -1, 1, 0, box.x, box.y + box.height]
    : [1, 0, 0, 1, box.x, box.y];

  const size = options.fontSize;
  const lineHeight = size * 1.25;
  const [vertical, horizontal] = options.position.split('-') as ['top' | 'bottom', 'left' | 'center' | 'right'];

  return lines.map((line, index) => {
    const x =
      horizontal === 'left' ? options.marginX
      : horizontal === 'right' ? viewWidth - options.marginX - line.width
      : (viewWidth - line.width) / 2;
    // 0.75 em approximates the cap height, so the top margin is measured to the top of the letters
    const y =
      vertical === 'top'
        ? viewHeight - options.marginY - size * 0.75 - index * lineHeight
        : options.marginY + (lines.length - 1 - index) * lineHeight;
    return { text: line.text, x: a * x + c * y + e, y: b * x + d * y + f, angle: quarterTurns * 90 };
  });
}

function fail(code: PDFErrorCode, message: string, details?: string): ProcessOutput {
  return {
    success: false,
    error: { code, category: ERROR_CODE_CATEGORY[code], message, details, recoverable: true },
  };
}

function visibleBox(page: PDFPage): { x: number; y: number; width: number; height: number } {
  const media = page.getMediaBox();
  let crop = media;
  try {
    crop = page.getCropBox();
  } catch {
    crop = media;
  }
  // The crop box cannot show anything outside the media box
  const x1 = Math.max(Math.min(crop.x, crop.x + crop.width), Math.min(media.x, media.x + media.width));
  const y1 = Math.max(Math.min(crop.y, crop.y + crop.height), Math.min(media.y, media.y + media.height));
  const x2 = Math.min(Math.max(crop.x, crop.x + crop.width), Math.max(media.x, media.x + media.width));
  const y2 = Math.min(Math.max(crop.y, crop.y + crop.height), Math.max(media.y, media.y + media.height));
  if (!(x2 > x1) || !(y2 > y1)) {
    return {
      x: Math.min(media.x, media.x + media.width),
      y: Math.min(media.y, media.y + media.height),
      width: Math.abs(media.width),
      height: Math.abs(media.height),
    };
  }
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

/**
 * Apply Bates numbers to the files, in the order given.
 *
 * Result: one PDF when a single file is given, otherwise a ZIP holding every
 * numbered PDF plus `bates-index.csv`. `metadata.entries` and `metadata.csv`
 * always carry the index log.
 */
export async function applyBatesNumbering(
  files: File[],
  options: Partial<BatesNumberingOptions> = {},
  onProgress?: ProgressCallback,
  isCancelled?: () => boolean
): Promise<ProcessOutput> {
  const opts: BatesNumberingOptions = { ...DEFAULT_BATES_OPTIONS, ...options };
  opts.digits = clampDigits(opts.digits);
  opts.prefix = opts.prefix ?? '';
  opts.suffix = opts.suffix ?? '';
  opts.secondLine = (opts.secondLine ?? '').trim();

  if (!files.length) {
    return fail(PDFErrorCode.INVALID_OPTIONS, 'Add at least one PDF file.');
  }
  if (!Number.isFinite(opts.startNumber) || opts.startNumber < 0 || !Number.isInteger(opts.startNumber)) {
    return fail(PDFErrorCode.INVALID_OPTIONS, 'The start number must be a whole number, 0 or greater.');
  }
  if (!Number.isFinite(opts.increment) || opts.increment < 1 || !Number.isInteger(opts.increment)) {
    return fail(PDFErrorCode.INVALID_OPTIONS, 'The increment must be a whole number, 1 or greater.');
  }
  if (!(opts.fontSize >= 4 && opts.fontSize <= 72)) {
    return fail(PDFErrorCode.INVALID_OPTIONS, 'The font size must be between 4 and 72 points.');
  }
  if (!(opts.marginX >= 0) || !(opts.marginY >= 0)) {
    return fail(PDFErrorCode.INVALID_OPTIONS, 'Margins cannot be negative.');
  }

  try {
    onProgress?.(2, 'Loading PDF library...');
    const pdfLib = await loadPdfLib();
    const { r, g, b } = parseHexColor(opts.color);
    const color = pdfLib.rgb(r, g, b);

    // Pass 1: read every file, so the whole sequence is known (and validated) before stamping
    const docs: { file: File; pdf: import('pdf-lib').PDFDocument; pageIndices: number[] }[] = [];
    for (let i = 0; i < files.length; i++) {
      if (isCancelled?.()) return fail(PDFErrorCode.PROCESSING_CANCELLED, 'Processing was cancelled.');
      const file = files[i];
      onProgress?.(2 + (28 * i) / files.length, `Reading ${file.name}...`);
      let pdf: import('pdf-lib').PDFDocument;
      try {
        pdf = await pdfLib.PDFDocument.load(new Uint8Array(await file.arrayBuffer()), { updateMetadata: false });
        // Touch the page tree now, so a damaged file is reported as unreadable
        pdf.getPageCount();
      } catch (error) {
        const detail = error instanceof Error ? error.message : 'Unknown error';
        if (/encrypt/i.test(detail)) {
          return fail(
            PDFErrorCode.PDF_ENCRYPTED,
            `"${file.name}" is password protected. Remove the protection with Decrypt PDF first.`,
            detail
          );
        }
        return fail(PDFErrorCode.PROCESSING_FAILED, `"${file.name}" could not be read as a PDF.`, detail);
      }
      let pageIndices: number[];
      try {
        pageIndices = parseBatesPageRange(opts.pageRanges[i], pdf.getPageCount());
      } catch (error) {
        return fail(
          PDFErrorCode.INVALID_OPTIONS,
          `${file.name}: ${error instanceof Error ? error.message : 'invalid page range'}`
        );
      }
      docs.push({ file, pdf, pageIndices });
    }

    const plans = planBatesSequence(docs.map(d => d.pageIndices.length), opts);
    const lastUsed = Math.max(0, ...plans.map(p => p.lastNumber ?? 0));
    if (lastUsed > Number.MAX_SAFE_INTEGER) {
      return fail(PDFErrorCode.INVALID_OPTIONS, 'The Bates numbers become too large. Lower the start number or increment.');
    }

    const totalStamped = plans.reduce((sum, p) => sum + p.numbers.length, 0);
    if (totalStamped === 0) {
      return fail(PDFErrorCode.INVALID_OPTIONS, 'No pages are selected for numbering.');
    }

    const entries: BatesIndexEntry[] = [];
    const outputs: Uint8Array[] = [];
    let done = 0;

    for (let i = 0; i < docs.length; i++) {
      const { file, pdf, pageIndices } = docs[i];
      const plan = plans[i];
      const font = await pdf.embedFont(pdfLib.StandardFonts.Helvetica);

      // Helvetica here covers Latin (WinAnsi) characters only
      const sample = `${opts.prefix}${opts.suffix}${opts.secondLine}`;
      try {
        font.encodeText(sample);
      } catch {
        return fail(
          PDFErrorCode.INVALID_OPTIONS,
          'The prefix, suffix or second line contains characters the stamp font cannot print. Use Latin letters, digits and common punctuation.'
        );
      }

      for (let k = 0; k < pageIndices.length; k++) {
        if (isCancelled?.()) return fail(PDFErrorCode.PROCESSING_CANCELLED, 'Processing was cancelled.');
        const page = pdf.getPage(pageIndices[k]);
        const bates = formatBatesNumber(plan.numbers[k], opts);
        const lines = [{ text: bates, width: font.widthOfTextAtSize(bates, opts.fontSize) }];
        if (opts.secondLine) {
          lines.push({ text: opts.secondLine, width: font.widthOfTextAtSize(opts.secondLine, opts.fontSize) });
        }
        const placements = layoutBatesStamp(visibleBox(page), page.getRotation().angle, lines, opts);
        for (const line of placements) {
          drawMarked(pdfLib, page, 'PDFCraftBates', () => {
            page.drawText(line.text, {
              x: line.x,
              y: line.y,
              size: opts.fontSize,
              font,
              color,
              rotate: pdfLib.degrees(line.angle),
            });
          });
        }
        done++;
        if (done % 10 === 0 || done === totalStamped) {
          onProgress?.(30 + (55 * done) / totalStamped, `Numbering ${file.name} (${k + 1}/${pageIndices.length})...`);
        }
      }

      const firstBates = plan.firstNumber === null ? '' : formatBatesNumber(plan.firstNumber, opts);
      const lastBates = plan.lastNumber === null ? '' : formatBatesNumber(plan.lastNumber, opts);
      entries.push({
        sourceName: file.name,
        outputName: buildBatesOutputName(file.name, firstBates, lastBates, opts.renameToRange),
        firstBates,
        lastBates,
        pageCount: pdf.getPageCount(),
        stampedPages: pageIndices.length,
      });
      outputs.push(await pdf.save({ useObjectStreams: true }));
      // Let the document be garbage collected before the next one is saved
      (docs[i] as { pdf: unknown }).pdf = null;
    }

    const uniqueNames = dedupeFileNames(entries.map(e => e.outputName));
    entries.forEach((entry, i) => { entry.outputName = uniqueNames[i]; });
    const csv = buildBatesCsv(entries);
    const metadata = {
      entries,
      csv,
      fileCount: entries.length,
      stampedPages: totalStamped,
      firstBates: entries.find(e => e.firstBates)?.firstBates ?? '',
      lastBates: [...entries].reverse().find(e => e.lastBates)?.lastBates ?? '',
    };

    if (entries.length === 1) {
      onProgress?.(100, 'Complete!');
      const blob = new Blob([new Uint8Array(outputs[0])], { type: 'application/pdf' });
      return { success: true, result: blob, filename: entries[0].outputName, metadata };
    }

    onProgress?.(88, 'Creating ZIP archive...');
    const JSZip = (await import('jszip')).default;
    const zip = new JSZip();
    entries.forEach((entry, i) => zip.file(entry.outputName, outputs[i]));
    // BOM so Excel opens the log as UTF-8
    zip.file('bates-index.csv', `\uFEFF${csv}`);
    const zipBlob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
    onProgress?.(100, 'Complete!');

    const first = metadata.firstBates;
    const last = metadata.lastBates;
    const zipName = opts.continuous && first
      ? `${sanitizeBatesFileName(`Bates_${first}-${last}`)}.zip`
      : 'bates-numbered.zip';
    return { success: true, result: zipBlob, filename: zipName, metadata };
  } catch (error) {
    return fail(
      PDFErrorCode.PROCESSING_FAILED,
      'Failed to apply Bates numbering.',
      error instanceof Error ? error.message : 'Unknown error'
    );
  }
}

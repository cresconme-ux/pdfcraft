/**
 * Preflight & Accessibility Check
 *
 * Inspects a PDF without changing it and produces a pass / warning / error
 * report: fonts, image resolution, colour, transparency, active content,
 * PDF/A identification and the basics of accessibility (tags, language,
 * title, bookmarks, alt text, extractable text).
 *
 * Everything is read with pdf-lib's low-level object model plus a small
 * content-stream scanner, so it runs fully in the browser. Where something
 * cannot be established reliably the result is "not determined" rather
 * than a pass.
 */

import type { PDFContext, PDFDocument, PDFObject } from 'pdf-lib';
import type { ProcessOutput } from '@/types/pdf';
import { PDFErrorCode, ERROR_CODE_CATEGORY } from '@/types/pdf';
import { loadPdfLib } from '../loader';

type PdfLib = Awaited<ReturnType<typeof loadPdfLib>>;
type Dict = import('pdf-lib').PDFDict;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type PreflightProfile = 'screen' | 'print' | 'archive' | 'accessibility';
export const PREFLIGHT_PROFILES: PreflightProfile[] = ['screen', 'print', 'archive', 'accessibility'];

/** pass: checked and fine. info: a fact, no action. unknown: could not be determined. */
export type PreflightSeverity = 'pass' | 'info' | 'warn' | 'fail' | 'unknown';

export type PreflightGroup =
  | 'document'
  | 'pages'
  | 'fonts'
  | 'images'
  | 'color'
  | 'security'
  | 'interactive'
  | 'archive'
  | 'accessibility';

export const PREFLIGHT_GROUPS: PreflightGroup[] = [
  'document',
  'pages',
  'fonts',
  'images',
  'color',
  'security',
  'interactive',
  'archive',
  'accessibility',
];

export type PreflightCheckId =
  | 'pdf-version'
  | 'encryption'
  | 'page-count'
  | 'page-sizes'
  | 'page-orientation'
  | 'fonts-embedded'
  | 'fonts-subset'
  | 'fonts-unicode'
  | 'image-resolution'
  | 'image-inventory'
  | 'color-spaces'
  | 'transparency'
  | 'javascript'
  | 'launch-actions'
  | 'embedded-files'
  | 'annotations'
  | 'form-fields'
  | 'xmp-metadata'
  | 'pdfa-id'
  | 'output-intent'
  | 'tagged'
  | 'language'
  | 'title'
  | 'display-doc-title'
  | 'bookmarks'
  | 'alt-text'
  | 'text-extractable';

export interface PreflightItem {
  id: PreflightCheckId;
  group: PreflightGroup;
  severity: PreflightSeverity;
  title: string;
  detail: string;
  /** 1-based page numbers the finding applies to (may be shortened, see pagesTotal). */
  pages?: number[];
  /** Number of affected pages when `pages` was shortened. */
  pagesTotal?: number;
  /** One line, plain English: how to fix it. */
  fix?: string;
  /** Id of the tool in this app that fixes it. */
  fixTool?: string;
}

export interface PreflightFontInfo {
  name: string;
  type: string;
  embedded: boolean;
  subset: boolean;
  /** One of the 14 standard PDF fonts (viewers substitute them when not embedded). */
  standard14: boolean;
  hasToUnicode: boolean;
  pages: number[];
}

export interface PreflightImageInfo {
  page: number;
  name: string;
  widthPx: number;
  heightPx: number;
  colorSpace: string;
  bitsPerComponent: number | null;
  filter: string;
  /** Placed size in points; null when the image is in the resources but its placement was not found. */
  placedWidthPt: number | null;
  placedHeightPt: number | null;
  /** Effective resolution (the lower of horizontal / vertical); null when not determined. */
  dpi: number | null;
  hasSoftMask: boolean;
  isMask: boolean;
  inline: boolean;
}

export interface PreflightPageSize {
  /** Displayed size in points (after rotation, using the crop box). */
  width: number;
  height: number;
  label: string;
  orientation: 'portrait' | 'landscape' | 'square';
  pages: number[];
}

export interface PreflightSummary {
  pass: number;
  info: number;
  warn: number;
  fail: number;
  unknown: number;
}

export interface PreflightFacts {
  pdfVersion: string | null;
  encrypted: boolean;
  pageCount: number;
  title: string | null;
  language: string | null;
  displayDocTitle: boolean | null;
  tagged: boolean;
  hasStructTree: boolean;
  pdfaPart: string | null;
  pdfaConformance: string | null;
  pdfuaPart: string | null;
  outputIntents: string[];
  bookmarkCount: number;
  annotationCount: number;
  formFieldCount: number;
  javascriptCount: number;
  launchActionCount: number;
  embeddedFileCount: number;
  colorSpaces: string[];
  transparencyPages: number[];
  imageOnlyPages: number[];
  textPages: number;
}

export interface PreflightReport {
  fileName: string;
  fileSize: number;
  profile: PreflightProfile;
  minImageDpi: number;
  bookmarkPageThreshold: number;
  generatedAt: string;
  summary: PreflightSummary;
  /** fail if any error, else warn if any warning, else pass. */
  verdict: 'pass' | 'warn' | 'fail';
  facts: PreflightFacts;
  pageSizes: PreflightPageSize[];
  fonts: PreflightFontInfo[];
  images: PreflightImageInfo[];
  items: PreflightItem[];
  /** Which quick fixes would change something. */
  quickFixes: { title: boolean; language: boolean; displayDocTitle: boolean };
  /** Things the checker does not look at, so the reader knows the limits. */
  limitations: string[];
}

export interface PreflightOptions {
  profile?: PreflightProfile;
  /** Images below this effective resolution are flagged. Default: 300 for print, otherwise 150. */
  minImageDpi?: number;
  /** Documents with more pages than this are expected to have bookmarks. Default 20. */
  bookmarkPageThreshold?: number;
  onProgress?: (progress: number, message?: string) => void;
}

export interface QuickFixOptions {
  /** New document title. Use `titleFromFileName` for "set title from file name". */
  title?: string;
  /** BCP 47 language tag, e.g. en, en-GB, ur-PK. */
  language?: string;
  /** Ask viewers to show the title instead of the file name. */
  displayDocTitle?: boolean;
}

export const DEFAULT_MIN_DPI: Record<PreflightProfile, number> = {
  screen: 150,
  print: 300,
  archive: 150,
  accessibility: 150,
};

type IssueLevel = 'fail' | 'warn' | 'info';

/** How serious a detected problem is under each profile. Anything not listed is a warning. */
export const PROFILE_RULES: Record<PreflightProfile, Partial<Record<PreflightCheckId, IssueLevel>>> = {
  screen: {
    encryption: 'info',
    'page-sizes': 'info',
    'page-orientation': 'info',
    'fonts-embedded': 'warn',
    'fonts-unicode': 'info',
    'image-resolution': 'warn',
    'color-spaces': 'info',
    transparency: 'info',
    javascript: 'warn',
    'launch-actions': 'warn',
    'embedded-files': 'info',
    'form-fields': 'info',
    'xmp-metadata': 'info',
    'pdfa-id': 'info',
    'output-intent': 'info',
    tagged: 'info',
    language: 'info',
    title: 'warn',
    'display-doc-title': 'info',
    bookmarks: 'info',
    'alt-text': 'info',
    'text-extractable': 'warn',
  },
  print: {
    encryption: 'fail',
    'page-sizes': 'warn',
    'page-orientation': 'warn',
    'fonts-embedded': 'fail',
    'fonts-unicode': 'info',
    'image-resolution': 'fail',
    'color-spaces': 'warn',
    transparency: 'warn',
    javascript: 'warn',
    'launch-actions': 'warn',
    'embedded-files': 'info',
    'form-fields': 'warn',
    'xmp-metadata': 'info',
    'pdfa-id': 'info',
    'output-intent': 'warn',
    tagged: 'info',
    language: 'info',
    title: 'info',
    'display-doc-title': 'info',
    bookmarks: 'info',
    'alt-text': 'info',
    'text-extractable': 'info',
  },
  archive: {
    encryption: 'fail',
    'page-sizes': 'info',
    'page-orientation': 'info',
    'fonts-embedded': 'fail',
    'fonts-unicode': 'warn',
    'image-resolution': 'info',
    'color-spaces': 'warn',
    transparency: 'warn',
    javascript: 'fail',
    'launch-actions': 'fail',
    'embedded-files': 'warn',
    'form-fields': 'info',
    'xmp-metadata': 'fail',
    'pdfa-id': 'fail',
    'output-intent': 'warn',
    tagged: 'info',
    language: 'info',
    title: 'warn',
    'display-doc-title': 'info',
    bookmarks: 'info',
    'alt-text': 'info',
    'text-extractable': 'warn',
  },
  accessibility: {
    encryption: 'warn',
    'page-sizes': 'info',
    'page-orientation': 'info',
    'fonts-embedded': 'warn',
    'fonts-unicode': 'warn',
    'image-resolution': 'info',
    'color-spaces': 'info',
    transparency: 'info',
    javascript: 'warn',
    'launch-actions': 'warn',
    'embedded-files': 'info',
    'form-fields': 'info',
    'xmp-metadata': 'info',
    'pdfa-id': 'info',
    'output-intent': 'info',
    tagged: 'fail',
    language: 'fail',
    title: 'fail',
    'display-doc-title': 'warn',
    bookmarks: 'warn',
    'alt-text': 'fail',
    'text-extractable': 'fail',
  },
};

// ---------------------------------------------------------------------------
// Small pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** "Site_Report_final.pdf" -> "Site Report final" */
export function titleFromFileName(fileName: string): string {
  return fileName
    .replace(/\.[a-z0-9]{1,5}$/i, '')
    .replace(/_+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isValidLanguageTag(tag: string): boolean {
  return /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/.test(tag.trim());
}

/** %PDF-x.y from the file header, or null. */
export function readHeaderVersion(bytes: Uint8Array): string | null {
  const head = latin1(bytes.subarray(0, Math.min(bytes.length, 1024)));
  const match = /%PDF-(\d\.\d)/.exec(head);
  return match ? match[1] : null;
}

const SUBSET_PREFIX = /^[A-Z]{6}\+/;
export function isSubsetFontName(name: string): boolean {
  return SUBSET_PREFIX.test(name);
}

const STANDARD_14 = new Set([
  'Courier', 'Courier-Bold', 'Courier-Oblique', 'Courier-BoldOblique',
  'Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique',
  'Times-Roman', 'Times-Bold', 'Times-Italic', 'Times-BoldItalic',
  'Symbol', 'ZapfDingbats',
]);
export function isStandard14Font(name: string): boolean {
  return STANDARD_14.has(name.replace(SUBSET_PREFIX, ''));
}

const NAMED_SIZES: [string, number, number][] = [
  ['A0', 2384, 3370], ['A1', 1684, 2384], ['A2', 1191, 1684], ['A3', 842, 1191],
  ['A4', 595, 842], ['A5', 420, 595], ['A6', 298, 420],
  ['Letter', 612, 792], ['Legal', 612, 1008], ['Tabloid', 792, 1224],
];

/** Human label for a page size in points, e.g. "A4 portrait (210 x 297 mm)". */
export function describePageSize(width: number, height: number): string {
  const short = Math.min(width, height);
  const long = Math.max(width, height);
  const named = NAMED_SIZES.find(([, w, h]) => Math.abs(w - short) <= 2.5 && Math.abs(h - long) <= 2.5);
  const mm = (pt: number) => Math.round((pt / 72) * 25.4);
  const orientation = Math.abs(width - height) < 1 ? 'square' : width > height ? 'landscape' : 'portrait';
  const dims = `${mm(width)} x ${mm(height)} mm`;
  return named ? `${named[0]} ${orientation} (${dims})` : `${dims} ${orientation}`;
}

/** Effective resolution of an image placed with the given matrix (a b c d of the CTM). */
export function effectiveDpi(
  widthPx: number,
  heightPx: number,
  ctm: readonly number[]
): { widthPt: number; heightPt: number; dpi: number | null } {
  const widthPt = Math.hypot(ctm[0], ctm[1]);
  const heightPt = Math.hypot(ctm[2], ctm[3]);
  if (!(widthPt > 0.01) || !(heightPt > 0.01) || !(widthPx > 0) || !(heightPx > 0)) {
    return { widthPt, heightPt, dpi: null };
  }
  return { widthPt, heightPt, dpi: Math.min((widthPx * 72) / widthPt, (heightPx * 72) / heightPt) };
}

function latin1(bytes: Uint8Array): string {
  let out = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk) as unknown as number[]);
  }
  return out;
}

function shortPages(pages: Iterable<number>, limit = 60): { pages: number[]; pagesTotal?: number } {
  const all = Array.from(new Set(pages)).sort((a, b) => a - b);
  return all.length > limit ? { pages: all.slice(0, limit), pagesTotal: all.length } : { pages: all };
}

// ---------------------------------------------------------------------------
// Content stream scanner
// ---------------------------------------------------------------------------

type Matrix = [number, number, number, number, number, number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** `m` applied first, then `ctm` (the PDF `cm` rule). */
export function multiplyMatrix(m: readonly number[], ctm: readonly number[]): Matrix {
  return [
    m[0] * ctm[0] + m[1] * ctm[2],
    m[0] * ctm[1] + m[1] * ctm[3],
    m[2] * ctm[0] + m[3] * ctm[2],
    m[2] * ctm[1] + m[3] * ctm[3],
    m[4] * ctm[0] + m[5] * ctm[2] + ctm[4],
    m[4] * ctm[1] + m[5] * ctm[3] + ctm[5],
  ];
}

export interface ContentOp {
  op: string;
  /** Numbers, names (with leading '/') — strings, arrays and dictionaries are left out. */
  args: (number | string)[];
  /** Total length of the string operands (bytes). */
  stringBytes: number;
  /** Set for BI: the inline image dictionary. */
  inlineImage?: Record<string, number | string>;
}

const WS = new Set([0, 9, 10, 12, 13, 32]);
const DELIM = new Set([40, 41, 60, 62, 91, 93, 123, 125, 47, 37]); // ( ) < > [ ] { } / %

/**
 * Split a content stream into operators with their operands. Tolerant: junk is
 * skipped rather than reported, since the aim is inspection, not validation.
 */
export function tokenizeContentStream(bytes: Uint8Array, onOp: (op: ContentOp) => void): void {
  const n = bytes.length;
  let i = 0;
  let args: (number | string)[] = [];
  let stringBytes = 0;

  const readRegular = (): string => {
    const start = i;
    while (i < n && !WS.has(bytes[i]) && !DELIM.has(bytes[i])) i++;
    return latin1(bytes.subarray(start, i));
  };

  while (i < n) {
    const c = bytes[i];
    if (WS.has(c)) { i++; continue; }
    if (c === 37) { // % comment
      while (i < n && bytes[i] !== 10 && bytes[i] !== 13) i++;
      continue;
    }
    if (c === 40) { // ( literal string )
      let depth = 1;
      i++;
      const start = i;
      let escapes = 0;
      while (i < n && depth > 0) {
        const ch = bytes[i];
        if (ch === 92) { i += 2; escapes++; continue; }
        if (ch === 40) depth++;
        else if (ch === 41) depth--;
        i++;
      }
      stringBytes += Math.max(0, i - 1 - start - escapes);
      continue;
    }
    if (c === 60) { // < hex string > or << dict
      if (bytes[i + 1] === 60) { i += 2; continue; }
      i++;
      const start = i;
      while (i < n && bytes[i] !== 62) i++;
      stringBytes += Math.ceil((i - start) / 2);
      i++;
      continue;
    }
    if (c === 62 || c === 91 || c === 93 || c === 123 || c === 125 || c === 41) { i++; continue; }
    if (c === 47) { // /Name
      i++;
      const raw = readRegular();
      args.push('/' + raw.replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))));
      continue;
    }
    if ((c >= 48 && c <= 57) || c === 43 || c === 45 || c === 46) {
      const token = readRegular();
      const value = Number(token);
      if (Number.isFinite(value)) args.push(value);
      else if (token === '') i++;
      continue;
    }

    const op = readRegular();
    if (op === '') { i++; continue; }

    if (op === 'BI') {
      // Inline image: key/value pairs up to ID, then raw data up to EI
      const dict: Record<string, number | string> = {};
      let key: string | null = null;
      let ended = false;
      while (i < n) {
        while (i < n && WS.has(bytes[i])) i++;
        if (i >= n) break;
        const ch = bytes[i];
        let value: number | string | null = null;
        if (ch === 47) {
          i++;
          value = '/' + readRegular();
        } else if (ch === 91) { // array, e.g. colour space or decode: keep as text
          const start = i;
          while (i < n && bytes[i] !== 93) i++;
          i++;
          value = latin1(bytes.subarray(start, i));
        } else if (ch === 40 || ch === 60 || ch === 62) {
          i++;
          continue;
        } else {
          const token = readRegular();
          if (token === '') { i++; continue; }
          if (token === 'ID') { ended = true; break; }
          const num = Number(token);
          value = Number.isFinite(num) ? num : token;
        }
        if (key === null) {
          key = typeof value === 'string' && value.startsWith('/') ? value.slice(1) : null;
        } else {
          dict[key] = value;
          key = null;
        }
      }
      if (ended) {
        i++; // single whitespace after ID
        while (i < n) {
          if (
            bytes[i] === 69 && bytes[i + 1] === 73 && // EI
            (i === 0 || WS.has(bytes[i - 1])) &&
            (i + 2 >= n || WS.has(bytes[i + 2]) || DELIM.has(bytes[i + 2]))
          ) {
            i += 2;
            break;
          }
          i++;
        }
      }
      onOp({ op: 'BI', args: [], stringBytes: 0, inlineImage: dict });
      args = [];
      stringBytes = 0;
      continue;
    }

    onOp({ op, args, stringBytes });
    args = [];
    stringBytes = 0;
  }
}

// ---------------------------------------------------------------------------
// Inspection
// ---------------------------------------------------------------------------

interface PageScan {
  /** false when a content stream could not be decoded. */
  readable: boolean;
  textOps: number;
  invisibleTextOps: number;
  imagePaints: number;
  /** Largest share of the page covered by one image (0-1). */
  maxImageCoverage: number;
}

class Inspector {
  private readonly lib: PdfLib;
  private readonly doc: PDFDocument;
  private readonly ctx: PDFContext;

  readonly fonts = new Map<Dict, PreflightFontInfo>();
  readonly images: PreflightImageInfo[] = [];
  /** Image XObjects seen in resources: dict -> static facts. */
  private readonly imageFacts = new Map<Dict, Omit<PreflightImageInfo, 'page' | 'name' | 'placedWidthPt' | 'placedHeightPt' | 'dpi' | 'inline'>>();
  /** page -> image dicts painted on it (to list unplaced resources afterwards). */
  private readonly paintedImages = new Map<number, Set<Dict>>();
  private readonly resourceImages = new Map<number, Map<Dict, string>>();
  readonly colorSpaces = new Map<string, Set<number>>();
  readonly transparencyPages = new Set<number>();
  readonly transparencyReasons = new Set<string>();

  constructor(lib: PdfLib, doc: PDFDocument) {
    this.lib = lib;
    this.doc = doc;
    this.ctx = doc.context;
  }

  // -- low-level access ------------------------------------------------------

  resolve(obj: PDFObject | undefined): PDFObject | undefined {
    try {
      return obj === undefined ? undefined : this.ctx.lookup(obj);
    } catch {
      return undefined;
    }
  }

  get(dict: Dict | undefined, key: string): PDFObject | undefined {
    if (!dict) return undefined;
    return this.resolve(dict.get(this.lib.PDFName.of(key)));
  }

  dict(obj: PDFObject | undefined): Dict | undefined {
    const value = this.resolve(obj);
    if (value instanceof this.lib.PDFDict) return value;
    if (value instanceof this.lib.PDFStream) return value.dict;
    return undefined;
  }

  getDict(dict: Dict | undefined, key: string): Dict | undefined {
    return this.dict(this.get(dict, key));
  }

  name(obj: PDFObject | undefined): string | undefined {
    const value = this.resolve(obj);
    return value instanceof this.lib.PDFName ? value.decodeText() : undefined;
  }

  getName(dict: Dict | undefined, key: string): string | undefined {
    return this.name(this.get(dict, key));
  }

  number(obj: PDFObject | undefined): number | undefined {
    const value = this.resolve(obj);
    return value instanceof this.lib.PDFNumber ? value.asNumber() : undefined;
  }

  getNumber(dict: Dict | undefined, key: string): number | undefined {
    return this.number(this.get(dict, key));
  }

  text(obj: PDFObject | undefined): string | undefined {
    const value = this.resolve(obj);
    if (value instanceof this.lib.PDFString || value instanceof this.lib.PDFHexString) {
      try {
        return value.decodeText();
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  array(obj: PDFObject | undefined): PDFObject[] {
    const value = this.resolve(obj);
    if (!(value instanceof this.lib.PDFArray)) return [];
    const out: PDFObject[] = [];
    for (let i = 0; i < value.size(); i++) out.push(value.get(i));
    return out;
  }

  streamBytes(obj: PDFObject | undefined): Uint8Array | null {
    const value = this.resolve(obj);
    try {
      if (value instanceof this.lib.PDFRawStream) return this.lib.decodePDFRawStream(value).decode();
      if (value instanceof this.lib.PDFStream) return value.getContents();
    } catch {
      return null;
    }
    return null;
  }

  // -- colour spaces ---------------------------------------------------------

  describeColorSpace(obj: PDFObject | undefined, resources?: Dict, depth = 0): string {
    const value = this.resolve(obj);
    if (value === undefined || depth > 4) return 'Unknown';
    if (value instanceof this.lib.PDFName) {
      const n = value.decodeText();
      const short: Record<string, string> = { G: 'DeviceGray', RGB: 'DeviceRGB', CMYK: 'DeviceCMYK', I: 'Indexed' };
      if (short[n]) return short[n];
      if (/^(DeviceGray|DeviceRGB|DeviceCMYK|Pattern)$/.test(n)) return n;
      const named = this.get(this.getDict(resources, 'ColorSpace'), n);
      return named === undefined ? n : this.describeColorSpace(named, resources, depth + 1);
    }
    if (value instanceof this.lib.PDFArray && value.size() > 0) {
      const family = this.name(value.get(0)) ?? 'Unknown';
      if (family === 'ICCBased') {
        const comps = this.getNumber(this.dict(value.get(1)), 'N');
        const kind = comps === 1 ? 'Gray' : comps === 3 ? 'RGB' : comps === 4 ? 'CMYK' : '';
        return kind ? `ICCBased ${kind}` : 'ICCBased';
      }
      if (family === 'Indexed' || family === 'I') {
        return `Indexed (${this.describeColorSpace(value.get(1), resources, depth + 1)})`;
      }
      if (family === 'Separation') {
        const ink = this.name(value.get(1));
        return ink && ink !== 'All' && ink !== 'None' ? `Separation (${ink})` : 'Separation';
      }
      if (family === 'Pattern' && value.size() > 1) return this.describeColorSpace(value.get(1), resources, depth + 1);
      return family;
    }
    return 'Unknown';
  }

  private noteColorSpace(name: string, page: number): void {
    if (!name || name === 'Pattern' || name === 'Unknown') return;
    let pages = this.colorSpaces.get(name);
    if (!pages) this.colorSpaces.set(name, (pages = new Set()));
    pages.add(page);
  }

  // -- resources -------------------------------------------------------------

  private noteFont(fontDict: Dict, page: number): void {
    let info = this.fonts.get(fontDict);
    if (!info) {
      const subtype = this.getName(fontDict, 'Subtype') ?? 'Unknown';
      let baseFont = this.getName(fontDict, 'BaseFont') ?? '';
      let descriptor = this.getDict(fontDict, 'FontDescriptor');
      let type = subtype;
      if (subtype === 'Type0') {
        const descendant = this.dict(this.array(this.get(fontDict, 'DescendantFonts'))[0]);
        descriptor = this.getDict(descendant, 'FontDescriptor');
        const cidType = this.getName(descendant, 'Subtype');
        type = cidType ? `Type0 (${cidType})` : 'Type0';
        baseFont = baseFont || (this.getName(descendant, 'BaseFont') ?? '');
      }
      const fontFile = descriptor
        ? ['FontFile', 'FontFile2', 'FontFile3'].some(k => descriptor!.has(this.lib.PDFName.of(k)))
        : false;
      // Type 3 glyphs are drawn by content streams stored in the file itself
      const embedded = subtype === 'Type3' ? true : fontFile;
      const name = baseFont || this.getName(fontDict, 'Name') || (subtype === 'Type3' ? '(Type 3 font)' : '(unnamed font)');
      info = {
        name,
        type,
        embedded,
        subset: isSubsetFontName(baseFont),
        standard14: subtype !== 'Type3' && isStandard14Font(baseFont),
        hasToUnicode: fontDict.has(this.lib.PDFName.of('ToUnicode')),
        pages: [],
      };
      this.fonts.set(fontDict, info);
    }
    if (info.pages[info.pages.length - 1] !== page) info.pages.push(page);
  }

  private noteTransparency(page: number, reason: string): void {
    this.transparencyPages.add(page);
    this.transparencyReasons.add(reason);
  }

  hasTransparencyGroup(dict: Dict | undefined): boolean {
    return this.getName(this.getDict(dict, 'Group'), 'S') === 'Transparency';
  }

  /** Fonts, images, forms and graphics states reachable from a resource dictionary. */
  walkResources(resources: Dict | undefined, page: number, seen: Set<Dict>): void {
    if (!resources || seen.has(resources)) return;
    seen.add(resources);

    const fonts = this.getDict(resources, 'Font');
    if (fonts) {
      for (const [, value] of fonts.entries()) {
        const font = this.dict(value);
        if (font) this.noteFont(font, page);
      }
    }

    const spaces = this.getDict(resources, 'ColorSpace');
    if (spaces) {
      for (const [, value] of spaces.entries()) this.noteColorSpace(this.describeColorSpace(value, resources), page);
    }

    const states = this.getDict(resources, 'ExtGState');
    if (states) {
      for (const [, value] of states.entries()) {
        const gs = this.dict(value);
        if (!gs) continue;
        const ca = this.getNumber(gs, 'ca');
        const CA = this.getNumber(gs, 'CA');
        if ((ca !== undefined && ca < 1) || (CA !== undefined && CA < 1)) this.noteTransparency(page, 'opacity below 100%');
        const blend = this.name(this.get(gs, 'BM')) ?? this.name(this.array(this.get(gs, 'BM'))[0]);
        if (blend && blend !== 'Normal' && blend !== 'Compatible') this.noteTransparency(page, `blend mode ${blend}`);
        const smask = this.get(gs, 'SMask');
        if (smask && !(smask instanceof this.lib.PDFName)) this.noteTransparency(page, 'soft mask');
        const gsFont = this.dict(this.array(this.get(gs, 'Font'))[0]);
        if (gsFont) this.noteFont(gsFont, page);
      }
    }

    const xobjects = this.getDict(resources, 'XObject');
    if (xobjects) {
      for (const [key, value] of xobjects.entries()) {
        const xobj = this.dict(value);
        if (!xobj || seen.has(xobj)) continue;
        const subtype = this.getName(xobj, 'Subtype');
        if (subtype === 'Image') {
          const facts = this.imageFactsFor(xobj, resources);
          if (facts.hasSoftMask) this.noteTransparency(page, 'image with soft mask');
          if (!facts.isMask) this.noteColorSpace(facts.colorSpace, page);
          let perPage = this.resourceImages.get(page);
          if (!perPage) this.resourceImages.set(page, (perPage = new Map()));
          if (!perPage.has(xobj)) perPage.set(xobj, key.decodeText());
        } else if (subtype === 'Form') {
          seen.add(xobj);
          if (this.hasTransparencyGroup(xobj)) this.noteTransparency(page, 'transparency group');
          this.walkResources(this.getDict(xobj, 'Resources'), page, seen);
        }
      }
    }
  }

  private imageFactsFor(xobj: Dict, resources?: Dict) {
    let facts = this.imageFacts.get(xobj);
    if (!facts) {
      const isMask = this.resolve(xobj.get(this.lib.PDFName.of('ImageMask'))) === this.lib.PDFBool.True;
      const filterObj = this.get(xobj, 'Filter');
      const filters = filterObj instanceof this.lib.PDFArray
        ? this.array(filterObj).map(f => this.name(f) ?? '?')
        : [this.name(filterObj) ?? ''];
      facts = {
        widthPx: this.getNumber(xobj, 'Width') ?? 0,
        heightPx: this.getNumber(xobj, 'Height') ?? 0,
        colorSpace: isMask ? 'Stencil mask (1-bit)' : this.describeColorSpace(this.get(xobj, 'ColorSpace'), resources),
        bitsPerComponent: isMask ? 1 : this.getNumber(xobj, 'BitsPerComponent') ?? null,
        filter: filters.filter(Boolean).join(' + ') || 'None',
        hasSoftMask: this.get(xobj, 'SMask') instanceof this.lib.PDFStream,
        isMask,
      };
      this.imageFacts.set(xobj, facts);
    }
    return facts;
  }

  // -- content ---------------------------------------------------------------

  private pageContentBytes(page: import('pdf-lib').PDFPage): Uint8Array | null {
    const contents = this.resolve(page.node.get(this.lib.PDFName.of('Contents')));
    if (contents === undefined) return new Uint8Array(0);
    const parts: Uint8Array[] = [];
    if (contents instanceof this.lib.PDFArray) {
      for (let i = 0; i < contents.size(); i++) {
        const bytes = this.streamBytes(contents.get(i));
        if (!bytes) return null;
        parts.push(bytes, new Uint8Array([10]));
      }
    } else {
      const bytes = this.streamBytes(contents);
      if (!bytes) return null;
      parts.push(bytes);
    }
    const total = parts.reduce((sum, p) => sum + p.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) { out.set(part, offset); offset += part.length; }
    return out;
  }

  scanPage(page: import('pdf-lib').PDFPage, pageNumber: number, pageArea: number): PageScan {
    const scan: PageScan = { readable: true, textOps: 0, invisibleTextOps: 0, imagePaints: 0, maxImageCoverage: 0 };
    const bytes = this.pageContentBytes(page);
    if (bytes === null) {
      scan.readable = false;
      return scan;
    }
    let resources: Dict | undefined;
    try {
      resources = page.node.Resources();
    } catch {
      resources = undefined;
    }
    this.scanStream(bytes, resources, IDENTITY, pageNumber, pageArea, scan, new Set(), 0);
    return scan;
  }

  private scanStream(
    bytes: Uint8Array,
    resources: Dict | undefined,
    startCtm: Matrix,
    page: number,
    pageArea: number,
    scan: PageScan,
    stack: Set<Dict>,
    depth: number
  ): void {
    let ctm = startCtm;
    const saved: Matrix[] = [];
    let renderMode = 0;
    const xobjects = this.getDict(resources, 'XObject');

    const paint = (widthPx: number, heightPx: number, colorSpace: string, extra: Partial<PreflightImageInfo>) => {
      const placed = effectiveDpi(widthPx, heightPx, ctm);
      scan.imagePaints++;
      if (pageArea > 0) {
        const area = Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]);
        scan.maxImageCoverage = Math.max(scan.maxImageCoverage, Math.min(1, area / pageArea));
      }
      if (this.images.length >= 5000) return;
      this.images.push({
        page,
        name: '',
        widthPx,
        heightPx,
        colorSpace,
        bitsPerComponent: null,
        filter: '',
        placedWidthPt: round(placed.widthPt, 2),
        placedHeightPt: round(placed.heightPt, 2),
        dpi: placed.dpi === null ? null : Math.round(placed.dpi),
        hasSoftMask: false,
        isMask: false,
        inline: false,
        ...extra,
      });
    };

    tokenizeContentStream(bytes, ({ op, args, stringBytes, inlineImage }) => {
      switch (op) {
        case 'q':
          saved.push(ctm);
          break;
        case 'Q':
          ctm = saved.pop() ?? ctm;
          break;
        case 'cm': {
          const m = args.filter((a): a is number => typeof a === 'number').slice(-6);
          if (m.length === 6) ctm = multiplyMatrix(m, ctm);
          break;
        }
        case 'Tr':
          if (typeof args[args.length - 1] === 'number') renderMode = args[args.length - 1] as number;
          break;
        case 'BT':
          break;
        case 'Tj':
        case 'TJ':
        case "'":
        case '"':
          if (stringBytes > 0) {
            scan.textOps++;
            if (renderMode === 3) scan.invisibleTextOps++;
          }
          break;
        case 'rg':
        case 'RG':
          this.noteColorSpace('DeviceRGB', page);
          break;
        case 'k':
        case 'K':
          this.noteColorSpace('DeviceCMYK', page);
          break;
        case 'g':
        case 'G':
          this.noteColorSpace('DeviceGray', page);
          break;
        case 'cs':
        case 'CS': {
          const name = args[args.length - 1];
          if (typeof name === 'string') {
            this.noteColorSpace(this.describeColorSpace(this.lib.PDFName.of(name.slice(1)), resources), page);
          }
          break;
        }
        case 'BI': {
          const d = inlineImage ?? {};
          const w = Number(d.W ?? d.Width ?? 0);
          const h = Number(d.H ?? d.Height ?? 0);
          const isMask = String(d.IM ?? d.ImageMask ?? '') === 'true';
          const rawCs = d.CS ?? d.ColorSpace;
          let cs = 'Unknown';
          if (isMask) cs = 'Stencil mask (1-bit)';
          else if (typeof rawCs === 'string' && rawCs.startsWith('/')) {
            cs = this.describeColorSpace(this.lib.PDFName.of(rawCs.slice(1)), resources);
          } else if (typeof rawCs === 'string') cs = /\/I(ndexed)?\b/.test(rawCs) ? 'Indexed' : 'Unknown';
          if (!isMask) this.noteColorSpace(cs, page);
          const bpc = Number(d.BPC ?? d.BitsPerComponent);
          paint(w, h, cs, {
            name: '(inline)',
            inline: true,
            isMask,
            bitsPerComponent: Number.isFinite(bpc) ? bpc : null,
            filter: String(d.F ?? d.Filter ?? 'None').replace(/^\//, ''),
          });
          break;
        }
        case 'Do': {
          const name = args[args.length - 1];
          if (typeof name !== 'string' || !xobjects) break;
          const xobj = this.getDict(xobjects, name.slice(1));
          if (!xobj) break;
          const subtype = this.getName(xobj, 'Subtype');
          if (subtype === 'Image') {
            const facts = this.imageFactsFor(xobj, resources);
            let painted = this.paintedImages.get(page);
            if (!painted) this.paintedImages.set(page, (painted = new Set()));
            painted.add(xobj);
            paint(facts.widthPx, facts.heightPx, facts.colorSpace, { ...facts, name: name.slice(1) });
          } else if (subtype === 'Form' && depth < 12 && !stack.has(xobj)) {
            const formBytes = this.streamBytes(this.resolve(xobjects.get(this.lib.PDFName.of(name.slice(1)))));
            if (formBytes === null) {
              scan.readable = false;
              break;
            }
            const m = this.array(this.get(xobj, 'Matrix')).map(v => this.number(v));
            const formMatrix = m.length === 6 && m.every(v => typeof v === 'number') ? (m as number[]) : IDENTITY;
            stack.add(xobj);
            this.scanStream(
              formBytes,
              this.getDict(xobj, 'Resources') ?? resources,
              multiplyMatrix(formMatrix, ctm),
              page,
              pageArea,
              scan,
              stack,
              depth + 1
            );
            stack.delete(xobj);
          }
          break;
        }
        default:
          break;
      }
    });
  }

  /** Images listed in a page's resources that the scanner never saw painted. */
  addUnplacedImages(): void {
    for (const [page, perPage] of this.resourceImages) {
      const painted = this.paintedImages.get(page);
      for (const [xobj, name] of perPage) {
        if (painted?.has(xobj) || this.images.length >= 5000) continue;
        const facts = this.imageFacts.get(xobj);
        if (!facts) continue;
        this.images.push({ page, name, placedWidthPt: null, placedHeightPt: null, dpi: null, inline: false, ...facts });
      }
    }
    this.images.sort((a, b) => a.page - b.page);
  }

  // -- whole-document scans --------------------------------------------------

  /** Count action dictionaries and embedded files anywhere in the file. */
  scanActions(): { javascript: number; launch: number; embeddedFiles: number; otherRisky: Map<string, number> } {
    const { PDFDict, PDFArray, PDFStream, PDFName } = this.lib;
    const S = PDFName.of('S');
    const JS = PDFName.of('JS');
    const TYPE = PDFName.of('Type');
    const EF = PDFName.of('EF');
    const result = { javascript: 0, launch: 0, embeddedFiles: 0, otherRisky: new Map<string, number>() };
    const risky = new Set(['SubmitForm', 'ImportData', 'GoToE', 'GoToR', 'Rendition', 'Movie', 'Sound']);

    const visit = (obj: PDFObject | undefined, depth: number): void => {
      if (obj === undefined || depth > 40) return;
      if (obj instanceof PDFStream) {
        visit(obj.dict, depth + 1);
        return;
      }
      if (obj instanceof PDFArray) {
        for (let i = 0; i < obj.size(); i++) visit(obj.get(i), depth + 1);
        return;
      }
      if (!(obj instanceof PDFDict)) return;
      const s = obj.get(S);
      const action = s instanceof PDFName ? s.decodeText() : undefined;
      if (action === 'JavaScript' || (obj.has(JS) && action !== 'Rendition')) result.javascript++;
      else if (action === 'Launch') result.launch++;
      else if (action && risky.has(action)) result.otherRisky.set(action, (result.otherRisky.get(action) ?? 0) + 1);
      const type = obj.get(TYPE);
      if (type instanceof PDFName && type.decodeText() === 'Filespec' && obj.has(EF)) result.embeddedFiles++;
      // Direct children only: indirect objects are visited from the top-level loop
      for (const [, value] of obj.entries()) visit(value, depth + 1);
    };

    for (const [, obj] of this.ctx.enumerateIndirectObjects()) visit(obj, 0);
    return result;
  }

  countOutlineItems(): number {
    const outlines = this.getDict(this.doc.catalog, 'Outlines');
    if (!outlines) return 0;
    const seen = new Set<Dict>();
    let count = 0;
    const queue: (Dict | undefined)[] = [this.getDict(outlines, 'First')];
    while (queue.length && count < 100000) {
      let item = queue.pop();
      while (item && !seen.has(item)) {
        seen.add(item);
        count++;
        queue.push(this.getDict(item, 'First'));
        item = this.getDict(item, 'Next');
      }
    }
    return count;
  }

  countFormFields(): { fields: number; hasXfa: boolean } {
    const acro = this.getDict(this.doc.catalog, 'AcroForm');
    if (!acro) return { fields: 0, hasXfa: false };
    const seen = new Set<Dict>();
    let fields = 0;
    const visit = (obj: PDFObject, depth: number): void => {
      const field = this.dict(obj);
      if (!field || seen.has(field) || depth > 50) return;
      seen.add(field);
      const kids = this.array(this.get(field, 'Kids'));
      // A terminal field has no kids, or only widget kids (which carry no /T)
      const childFields = kids.filter(k => this.dict(k)?.has(this.lib.PDFName.of('T')));
      if (childFields.length === 0) fields++;
      else childFields.forEach(k => visit(k, depth + 1));
    };
    this.array(this.get(acro, 'Fields')).forEach(f => visit(f, 0));
    return { fields, hasXfa: acro.has(this.lib.PDFName.of('XFA')) };
  }

  /** Figure elements in the structure tree, and which of them lack alternate text. */
  scanStructureFigures(pageIndexByRef: Map<string, number>): { figures: number; missingAlt: number; pages: Set<number>; elements: number; truncated: boolean } {
    const root = this.getDict(this.doc.catalog, 'StructTreeRoot');
    const result = { figures: 0, missingAlt: 0, pages: new Set<number>(), elements: 0, truncated: false };
    if (!root) return result;
    const roleMap = this.getDict(root, 'RoleMap');
    const mapRole = (role: string | undefined): string | undefined => {
      let current = role;
      for (let i = 0; i < 6 && current && roleMap; i++) {
        const mapped = this.getName(roleMap, current);
        if (!mapped || mapped === current) break;
        current = mapped;
      }
      return current;
    };
    const seen = new Set<Dict>();
    const stack: { obj: PDFObject | undefined; page: number | undefined }[] = [{ obj: root.get(this.lib.PDFName.of('K')), page: undefined }];
    while (stack.length) {
      if (result.elements > 400000) {
        result.truncated = true;
        break;
      }
      const { obj, page: inherited } = stack.pop()!;
      const value = this.resolve(obj);
      if (value instanceof this.lib.PDFArray) {
        for (let i = 0; i < value.size(); i++) stack.push({ obj: value.get(i), page: inherited });
        continue;
      }
      if (!(value instanceof this.lib.PDFDict) || seen.has(value)) continue;
      seen.add(value);
      const type = this.getName(value, 'Type');
      if (type === 'MCR' || type === 'OBJR') continue;
      result.elements++;
      const pg = value.get(this.lib.PDFName.of('Pg'));
      const page = pg instanceof this.lib.PDFRef ? pageIndexByRef.get(pg.toString()) ?? inherited : inherited;
      if (mapRole(this.getName(value, 'S')) === 'Figure') {
        result.figures++;
        const alt = this.text(this.get(value, 'Alt')) ?? this.text(this.get(value, 'ActualText'));
        if (!alt || !alt.trim()) {
          result.missingAlt++;
          if (page !== undefined) result.pages.add(page + 1);
        }
      }
      stack.push({ obj: value.get(this.lib.PDFName.of('K')), page });
    }
    return result;
  }
}

function round(value: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** First match of an XMP property written as an attribute or as an element. */
function xmpValue(xmp: string, property: string): string | null {
  const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const attr = new RegExp(`${escaped}\\s*=\\s*["']([^"']*)["']`).exec(xmp);
  if (attr) return attr[1].trim();
  const element = new RegExp(`<${escaped}[^>]*>\\s*([^<]*?)\\s*</${escaped}>`).exec(xmp);
  return element ? element[1].trim() : null;
}

function decodeXmp(bytes: Uint8Array): string {
  if (bytes.length >= 2 && ((bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0xff && bytes[1] === 0xfe))) {
    const le = bytes[0] === 0xff;
    let out = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode(le ? bytes[i] | (bytes[i + 1] << 8) : (bytes[i] << 8) | bytes[i + 1]);
    }
    return out;
  }
  return latin1(bytes);
}

/**
 * Inspect a PDF and build the report. Never modifies the file.
 * Throws only when the file cannot be opened as a PDF at all.
 */
export async function runPreflight(file: File, options: PreflightOptions = {}): Promise<PreflightReport> {
  const profile: PreflightProfile = options.profile ?? 'screen';
  const minImageDpi = options.minImageDpi && options.minImageDpi > 0 ? options.minImageDpi : DEFAULT_MIN_DPI[profile];
  const bookmarkPageThreshold = options.bookmarkPageThreshold && options.bookmarkPageThreshold > 0 ? options.bookmarkPageThreshold : 20;
  const progress = options.onProgress ?? (() => undefined);

  progress(3, 'Loading PDF library...');
  const lib = await loadPdfLib();
  const bytes = new Uint8Array(await file.arrayBuffer());
  progress(8, 'Reading document...');
  let doc: PDFDocument;
  try {
    doc = await lib.PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
    // Touch the page tree now, so a damaged file fails here with a clear message
    doc.getPageCount();
  } catch (error) {
    throw new Error(`The file is damaged or is not a PDF, so it cannot be inspected. (${error instanceof Error ? error.message : 'unknown error'})`);
  }
  const ins = new Inspector(lib, doc);
  const catalog = doc.catalog;
  const encrypted = doc.isEncrypted;

  const rules = PROFILE_RULES[profile];
  const items: PreflightItem[] = [];
  const add = (
    id: PreflightCheckId,
    group: PreflightGroup,
    outcome: 'ok' | 'issue' | 'info' | 'unknown',
    title: string,
    detail: string,
    extra: Partial<Pick<PreflightItem, 'pages' | 'pagesTotal' | 'fix' | 'fixTool'>> = {}
  ) => {
    const severity: PreflightSeverity =
      outcome === 'ok' ? 'pass' : outcome === 'info' ? 'info' : outcome === 'unknown' ? 'unknown' : rules[id] ?? 'warn';
    const item: PreflightItem = { id, group, severity, title, detail };
    if (extra.pages && extra.pages.length) item.pages = extra.pages;
    if (extra.pagesTotal) item.pagesTotal = extra.pagesTotal;
    // A fix hint only makes sense when there is something to fix or to find out
    if (outcome === 'issue' || outcome === 'unknown') {
      if (extra.fix) item.fix = extra.fix;
      if (extra.fixTool) item.fixTool = extra.fixTool;
    }
    items.push(item);
  };
  const ENCRYPTED_NOTE = 'Not determined: the file is encrypted, so its contents cannot be read here.';
  const DECRYPT_FIX = { fix: 'Use Decrypt PDF to remove the protection, then run the check again.', fixTool: 'decrypt-pdf' };

  // ---- Document -----------------------------------------------------------
  let pdfVersion = readHeaderVersion(bytes);
  const catalogVersion = ins.getName(catalog, 'Version');
  if (catalogVersion && /^\d\.\d$/.test(catalogVersion) && (!pdfVersion || Number(catalogVersion) > Number(pdfVersion))) {
    pdfVersion = catalogVersion;
  }
  if (pdfVersion) add('pdf-version', 'document', 'info', `PDF version ${pdfVersion}`, 'Version declared by the file.');
  else add('pdf-version', 'document', 'unknown', 'PDF version not determined', 'The file has no readable %PDF header.');

  if (encrypted) {
    add('encryption', 'document', 'issue', 'The file is encrypted',
      'It has a password or permission restrictions. Printers and archives usually reject encrypted files, and several checks below cannot be completed.',
      DECRYPT_FIX);
  } else {
    add('encryption', 'document', 'ok', 'Not encrypted', 'No password or permission restrictions.');
  }

  // ---- Pages --------------------------------------------------------------
  const pages = doc.getPages();
  const pageCount = pages.length;
  add('page-count', 'pages', 'info', plural(pageCount, 'page'), 'Total pages in the document.');

  const pageIndexByRef = new Map<string, number>();
  const sizeGroups = new Map<string, PreflightPageSize>();
  const pageAreas: number[] = [];
  pages.forEach((page, index) => {
    pageIndexByRef.set(page.ref.toString(), index);
    let box = page.getMediaBox();
    try {
      box = page.getCropBox();
    } catch {
      // keep the media box
    }
    const turned = (((page.getRotation().angle % 360) + 360) % 360) % 180 === 90;
    const width = Math.abs(turned ? box.height : box.width);
    const height = Math.abs(turned ? box.width : box.height);
    pageAreas.push(width * height);
    const key = `${Math.round(width)}x${Math.round(height)}`;
    let group = sizeGroups.get(key);
    if (!group) {
      group = {
        width: round(width, 1),
        height: round(height, 1),
        label: describePageSize(width, height),
        orientation: Math.abs(width - height) < 1 ? 'square' : width > height ? 'landscape' : 'portrait',
        pages: [],
      };
      sizeGroups.set(key, group);
    }
    group.pages.push(index + 1);
  });
  const pageSizes = Array.from(sizeGroups.values()).sort((a, b) => b.pages.length - a.pages.length);

  // Sizes that differ only by orientation count as the same paper size
  const paperKey = (size: PreflightPageSize) =>
    `${Math.round(Math.min(size.width, size.height) / 3)}x${Math.round(Math.max(size.width, size.height) / 3)}`;
  const paperPages = new Map<string, number>();
  for (const size of pageSizes) paperPages.set(paperKey(size), (paperPages.get(paperKey(size)) ?? 0) + size.pages.length);
  const paperKeys = new Set(paperPages.keys());
  const mainPaper = Array.from(paperPages.entries()).sort((x, y) => y[1] - x[1])[0]?.[0];
  if (pageCount === 0) {
    add('page-sizes', 'pages', 'unknown', 'Page sizes not determined', 'The document has no pages.');
  } else if (paperKeys.size > 1) {
    const minority = pageSizes.filter(s => paperKey(s) !== mainPaper).flatMap(s => s.pages);
    add('page-sizes', 'pages', 'issue', `Mixed page sizes (${paperKeys.size} different)`,
      pageSizes.map(s => `${s.label}: ${plural(s.pages.length, 'page')}`).join('; '),
      { ...shortPages(minority), fix: 'Use Fix Page Size to bring every page to one size, if a uniform size is required.', fixTool: 'fix-page-size' });
  } else {
    add('page-sizes', 'pages', 'ok', `One page size: ${pageSizes[0].label.replace(/ (portrait|landscape|square)/, '')}`,
      pageSizes.map(s => `${s.label}: ${plural(s.pages.length, 'page')}`).join('; '));
  }
  const portrait = pageSizes.filter(s => s.orientation === 'portrait').flatMap(s => s.pages);
  const landscape = pageSizes.filter(s => s.orientation === 'landscape').flatMap(s => s.pages);
  if (portrait.length && landscape.length) {
    const fewer = portrait.length <= landscape.length ? portrait : landscape;
    add('page-orientation', 'pages', 'issue', 'Mixed orientations',
      `${plural(portrait.length, 'portrait page')} and ${plural(landscape.length, 'landscape page')}.`,
      { ...shortPages(fewer), fix: 'Use Rotate PDF if some pages are turned the wrong way; drawings mixed with text pages are normal.', fixTool: 'rotate-pdf' });
  } else if (pageCount > 0) {
    add('page-orientation', 'pages', 'ok', 'One orientation', landscape.length ? 'All pages are landscape.' : portrait.length ? 'All pages are portrait.' : 'All pages are square.');
  }

  // ---- Resources and content ----------------------------------------------
  const unreadablePages: number[] = [];
  const imageOnlyPages: number[] = [];
  const emptyPages: number[] = [];
  let textPages = 0;
  let invisibleOnlyPages = 0;
  // A page-level group only declares the blending space; on its own it is not transparency
  let declaredGroupPages = 0;
  for (let index = 0; index < pageCount; index++) {
    const page = pages[index];
    const pageNumber = index + 1;
    if (index % 5 === 0) {
      progress(12 + (70 * index) / Math.max(1, pageCount), `Inspecting page ${pageNumber} of ${pageCount}...`);
      // Give the browser a chance to repaint on long documents
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
    try {
      let resources: Dict | undefined;
      try {
        resources = page.node.Resources();
      } catch {
        resources = undefined;
      }
      ins.walkResources(resources, pageNumber, new Set());
      if (ins.hasTransparencyGroup(page.node)) declaredGroupPages++;
      // Annotation appearances can also carry fonts (form fields, stamps)
      for (const annotObj of ins.array(ins.resolve(page.node.get(lib.PDFName.of('Annots'))))) {
        const ap = ins.getDict(ins.dict(annotObj), 'AP');
        const normal = ins.getDict(ap, 'N');
        if (normal) ins.walkResources(ins.getDict(normal, 'Resources'), pageNumber, new Set());
      }
      if (encrypted) {
        unreadablePages.push(pageNumber);
        continue;
      }
      const scan = ins.scanPage(page, pageNumber, pageAreas[index]);
      if (!scan.readable) {
        unreadablePages.push(pageNumber);
      } else if (scan.textOps > 0) {
        textPages++;
        if (scan.textOps === scan.invisibleTextOps) invisibleOnlyPages++;
      } else if (scan.imagePaints > 0) {
        imageOnlyPages.push(pageNumber);
      } else {
        emptyPages.push(pageNumber);
      }
    } catch {
      unreadablePages.push(pageNumber);
    }
  }
  ins.addUnplacedImages();
  progress(84, 'Checking document structure...');

  // ---- Fonts ----------------------------------------------------------------
  const fonts = Array.from(ins.fonts.values()).sort((a, b) => a.name.localeCompare(b.name));
  const notEmbedded = fonts.filter(f => !f.embedded);
  if (fonts.length === 0) {
    add('fonts-embedded', 'fonts', 'info', 'No fonts used', 'The pages do not reference any font (typical for scans and pure drawings).');
  } else if (notEmbedded.length) {
    add('fonts-embedded', 'fonts', 'issue', `${plural(notEmbedded.length, 'font')} not embedded`,
      `${notEmbedded.map(f => f.name + (f.standard14 ? ' (standard font)' : '')).join(', ')}. Another computer or a printer will substitute its own font, which can change spacing, line breaks and special characters.`,
      { ...shortPages(notEmbedded.flatMap(f => f.pages)), fix: 'Use Font to Outline to turn the text into shapes, or re-export from the source program with "embed fonts" switched on.', fixTool: 'font-to-outline' });
  } else {
    add('fonts-embedded', 'fonts', 'ok', `All ${plural(fonts.length, 'font')} embedded`, fonts.map(f => f.name).join(', '));
  }
  const fullyEmbedded = fonts.filter(f => f.embedded && !f.subset && !f.type.startsWith('Type3'));
  if (fonts.length) {
    const subset = fonts.filter(f => f.subset).length;
    add('fonts-subset', 'fonts', 'info', `${subset} of ${plural(fonts.length, 'font')} subset`,
      fullyEmbedded.length
        ? `Embedded in full (larger file, but editable): ${fullyEmbedded.map(f => f.name).join(', ')}.`
        : 'Subset fonts carry only the characters used, which keeps the file small.');
  }
  const noUnicode = fonts.filter(f => f.type.startsWith('Type0') && !f.hasToUnicode);
  const type3 = fonts.filter(f => f.type === 'Type3' && !f.hasToUnicode);
  if (noUnicode.length || type3.length) {
    const list = [...noUnicode, ...type3];
    add('fonts-unicode', 'fonts', 'issue', `${plural(list.length, 'font')} without a Unicode map`,
      `${list.map(f => f.name).join(', ')}. Copying, searching and screen readers may give wrong characters for text in these fonts.`,
      { ...shortPages(list.flatMap(f => f.pages)), fix: 'Use OCR PDF to add a reliable text layer, or re-export from the source program.', fixTool: 'ocr-pdf' });
  } else if (fonts.length) {
    add('fonts-unicode', 'fonts', 'info', 'Unicode mapping: no obvious problem',
      'Composite and Type 3 fonts all carry a ToUnicode map. Simple fonts were not verified glyph by glyph.');
  }

  // ---- Images ---------------------------------------------------------------
  const images = ins.images;
  const measurable = images.filter(i => i.dpi !== null && !i.isMask && i.widthPx > 16 && i.heightPx > 16);
  const lowRes = measurable.filter(i => (i.dpi as number) < minImageDpi);
  const unmeasured = images.filter(i => i.dpi === null && !i.isMask);
  if (encrypted) {
    add('image-resolution', 'images', 'unknown', 'Image resolution not determined', ENCRYPTED_NOTE, DECRYPT_FIX);
  } else if (images.length === 0) {
    add('image-resolution', 'images', unreadablePages.length ? 'unknown' : 'info',
      unreadablePages.length ? 'Image resolution not determined' : 'No images',
      unreadablePages.length ? 'Some page content could not be decoded.' : 'The pages contain no raster images.',
      unreadablePages.length ? shortPages(unreadablePages) : {});
  } else if (lowRes.length) {
    const worst = Math.min(...lowRes.map(i => i.dpi as number));
    add('image-resolution', 'images', 'issue', `${plural(lowRes.length, 'image')} below ${minImageDpi} dpi`,
      `Lowest effective resolution: ${worst} dpi at the size it is placed. Low-resolution images look soft or blocky${profile === 'print' ? ' in print' : ''}. Resolution cannot be added afterwards.`,
      { ...shortPages(lowRes.map(i => i.page)), fix: 'Replace the image with a higher-resolution original, or place it smaller. Use Extract Images from PDF to see which picture it is.', fixTool: 'extract-images' });
  } else if (measurable.length === 0) {
    add('image-resolution', 'images', 'unknown', 'Image resolution not determined',
      `${plural(images.length, 'image')} found, but none could be measured (stencil masks, tiny images, or images whose placement was not found).`,
      shortPages(images.map(i => i.page)));
  } else {
    const lowest = Math.min(...measurable.map(i => i.dpi as number));
    add('image-resolution', 'images', 'ok', `All measured images are ${minImageDpi} dpi or more`,
      `${plural(measurable.length, 'image')} measured; lowest effective resolution ${lowest} dpi.` +
      (unmeasured.length ? ` ${plural(unmeasured.length, 'image')} could not be measured.` : ''));
  }
  if (images.length) {
    const spaces = Array.from(new Set(images.map(i => i.colorSpace))).join(', ');
    add('image-inventory', 'images', 'info', plural(images.length, 'image placement'),
      `Colour: ${spaces}.` + (images.length >= 5000 ? ' The list was cut off at 5000 images.' : ''));
  }

  // ---- Colour ---------------------------------------------------------------
  const spaceNames = Array.from(ins.colorSpaces.keys()).sort();
  const outputIntentDicts = ins.array(ins.get(catalog, 'OutputIntents')).map(o => ins.dict(o)).filter((d): d is Dict => !!d);
  const outputIntents = outputIntentDicts.map(d => {
    const subtype = ins.getName(d, 'S') ?? 'Unknown';
    const id = ins.text(ins.get(d, 'OutputConditionIdentifier')) ?? ins.text(ins.get(d, 'OutputCondition')) ?? ins.text(ins.get(d, 'Info'));
    return `${subtype}${id && !encrypted ? ` (${id})` : ''}${d.has(lib.PDFName.of('DestOutputProfile')) ? '' : ' - no ICC profile'}`;
  });
  const has = (prefix: string) => spaceNames.some(s => s === prefix || s === `Indexed (${prefix})`);
  const pagesOf = (prefix: string) =>
    spaceNames.filter(s => s === prefix || s === `Indexed (${prefix})`).flatMap(s => Array.from(ins.colorSpaces.get(s) ?? []));
  if (encrypted || (unreadablePages.length === pageCount && pageCount > 0)) {
    add('color-spaces', 'color', 'unknown', 'Colour spaces not fully determined',
      spaceNames.length ? `Found in resources: ${spaceNames.join(', ')}. Page content could not be read.` : 'Page content could not be read.',
      encrypted ? DECRYPT_FIX : {});
  } else if (spaceNames.length === 0) {
    add('color-spaces', 'color', 'info', 'No colour information found', 'The pages set no colour (blank pages or default black only).');
  } else {
    const list = spaceNames.join(', ');
    if (profile === 'print' && has('DeviceRGB')) {
      add('color-spaces', 'color', 'issue', 'RGB colour in a print file',
        `Colour spaces used: ${list}. Uncalibrated RGB is converted to CMYK by the printer, so colours can shift. Ask your printer whether RGB is acceptable.`,
        { ...shortPages(pagesOf('DeviceRGB')), fix: 'Export from the source program in CMYK or with the printer\'s ICC profile. PDF to Greyscale helps for black-only jobs.', fixTool: 'pdf-to-greyscale' });
    } else if (profile === 'archive' && outputIntents.length === 0 && (has('DeviceRGB') || has('DeviceCMYK') || has('DeviceGray'))) {
      add('color-spaces', 'color', 'issue', 'Device colour without an output intent',
        `Colour spaces used: ${list}. PDF/A needs device colours to be tied to an ICC profile through an output intent.`,
        { fix: 'Use PDF to PDF/A, which adds the output intent.', fixTool: 'pdf-to-pdfa' });
    } else if (profile === 'screen' && has('DeviceCMYK')) {
      add('color-spaces', 'color', 'info', `Colour spaces: ${list}`, 'CMYK is meant for print; on screens the colours may look duller than intended.');
    } else {
      add('color-spaces', 'color', 'ok', `Colour spaces: ${list}`, 'Nothing unusual for this profile.');
    }
  }

  const transparencyPages = Array.from(ins.transparencyPages).sort((a, b) => a - b);
  if (transparencyPages.length) {
    add('transparency', 'color', 'issue', `Transparency on ${plural(transparencyPages.length, 'page')}`,
      `Found: ${Array.from(ins.transparencyReasons).join(', ')}. Older printing workflows and PDF/A-1 need transparency flattened.`,
      { ...shortPages(transparencyPages), fix: 'Use Rasterize PDF on the affected pages, or export from the source program with transparency flattened (PDF/X-1a).', fixTool: 'rasterize-pdf' });
  } else {
    add('transparency', 'color', 'ok', 'No transparency found',
      'No soft masks, blend modes, reduced opacity or transparent form groups in the page resources.' +
      (declaredGroupPages ? ` ${plural(declaredGroupPages, 'page')} declare a transparency blending space, which is harmless by itself.` : ''));
  }

  // ---- Security -------------------------------------------------------------
  const actions = ins.scanActions();
  if (actions.javascript) {
    add('javascript', 'security', 'issue', `${plural(actions.javascript, 'JavaScript action')}`,
      'Scripts can run when the file is opened or a field is used. Many organisations block such files, and PDF/A forbids them.',
      { fix: 'Use Sanitize PDF to remove scripts.', fixTool: 'sanitize-pdf' });
  } else {
    add('javascript', 'security', 'ok', 'No JavaScript', 'No script actions found.');
  }
  const otherActions = Array.from(actions.otherRisky.entries()).map(([k, v]) => `${k} x${v}`).join(', ');
  if (actions.launch) {
    add('launch-actions', 'security', 'issue', `${plural(actions.launch, 'launch action')}`,
      `The file can ask the viewer to open another program or file.${otherActions ? ` Other external actions: ${otherActions}.` : ''}`,
      { fix: 'Use Sanitize PDF to remove launch actions.', fixTool: 'sanitize-pdf' });
  } else if (otherActions) {
    add('launch-actions', 'security', 'info', 'No launch actions', `Other external actions present: ${otherActions}.`);
  } else {
    add('launch-actions', 'security', 'ok', 'No launch actions', 'Nothing in the file starts another program.');
  }
  if (actions.embeddedFiles) {
    add('embedded-files', 'security', 'issue', `${plural(actions.embeddedFiles, 'embedded file')}`,
      'Attachments travel inside the PDF. PDF/A-1 and PDF/A-2 do not allow arbitrary attachments.',
      { fix: 'Use Extract Attachments to save them, and Edit Attachments to remove them.', fixTool: 'edit-attachments' });
  } else {
    add('embedded-files', 'security', 'ok', 'No embedded files', 'No attachments found.');
  }

  // ---- Interactive ----------------------------------------------------------
  const annotationTypes = new Map<string, number>();
  const annotationPages = new Set<number>();
  let annotationCount = 0;
  pages.forEach((page, index) => {
    for (const annotObj of ins.array(ins.resolve(page.node.get(lib.PDFName.of('Annots'))))) {
      const subtype = ins.getName(ins.dict(annotObj), 'Subtype') ?? 'Unknown';
      if (subtype === 'Widget') continue; // counted as form fields
      annotationCount++;
      annotationPages.add(index + 1);
      annotationTypes.set(subtype, (annotationTypes.get(subtype) ?? 0) + 1);
    }
  });
  add('annotations', 'interactive', 'info', plural(annotationCount, 'annotation'),
    annotationCount
      ? Array.from(annotationTypes.entries()).map(([k, v]) => `${k}: ${v}`).join(', ') + '. Comments and markups may not print.'
      : 'No comments, links or markups.',
    annotationCount ? shortPages(annotationPages) : {});
  const form = ins.countFormFields();
  if (form.fields || form.hasXfa) {
    add('form-fields', 'interactive', 'issue', `${plural(form.fields, 'form field')}${form.hasXfa ? ' (XFA form)' : ''}`,
      'Fillable fields can still be changed and may print differently from what is on screen.' +
      (form.hasXfa ? ' XFA forms only work in a few viewers.' : ''),
      { fix: 'Use Flatten PDF to make the filled-in values a permanent part of the page.', fixTool: 'flatten-pdf' });
  } else {
    add('form-fields', 'interactive', 'ok', 'No form fields', 'The document is not a fillable form.');
  }

  // ---- Archive --------------------------------------------------------------
  let pdfaPart: string | null = null;
  let pdfaConformance: string | null = null;
  let pdfuaPart: string | null = null;
  let xmpTitle: string | null = null;
  const metadataObj = ins.get(catalog, 'Metadata');
  let xmpState: 'missing' | 'unreadable' | 'ok' = 'missing';
  if (metadataObj instanceof lib.PDFStream) {
    const xmpBytes = ins.streamBytes(metadataObj);
    const xmp = xmpBytes ? decodeXmp(xmpBytes) : '';
    if (!xmpBytes || !/<(x:xmpmeta|rdf:RDF)/.test(xmp)) {
      xmpState = 'unreadable';
    } else {
      xmpState = 'ok';
      pdfaPart = xmpValue(xmp, 'pdfaid:part');
      pdfaConformance = xmpValue(xmp, 'pdfaid:conformance');
      pdfuaPart = xmpValue(xmp, 'pdfuaid:part');
      const titleBlock = /<dc:title>([\s\S]*?)<\/dc:title>/.exec(xmp);
      const li = titleBlock ? /<rdf:li[^>]*>([^<]*)<\/rdf:li>/.exec(titleBlock[1]) : null;
      xmpTitle = li && li[1].trim() ? li[1].trim() : null;
    }
  }
  if (xmpState === 'ok') {
    add('xmp-metadata', 'archive', 'ok', 'XMP metadata present', 'The document carries an XMP metadata packet.');
  } else if (xmpState === 'unreadable') {
    add('xmp-metadata', 'archive', 'unknown', 'XMP metadata not readable',
      encrypted ? ENCRYPTED_NOTE : 'A metadata stream exists but could not be decoded as XMP.', encrypted ? DECRYPT_FIX : {});
  } else {
    add('xmp-metadata', 'archive', 'issue', 'No XMP metadata', 'PDF/A requires an XMP metadata packet.',
      { fix: 'Use PDF to PDF/A, which writes the XMP metadata.', fixTool: 'pdf-to-pdfa' });
  }
  if (pdfaPart) {
    add('pdfa-id', 'archive', 'info', `Claims PDF/A-${pdfaPart}${(pdfaConformance ?? '').toLowerCase()}`,
      'The metadata identifies the file as PDF/A. This is a claim made by the file; full PDF/A validation is not performed here.');
  } else if (xmpState === 'unreadable') {
    add('pdfa-id', 'archive', 'unknown', 'PDF/A identification not determined', 'The XMP metadata could not be read.', encrypted ? DECRYPT_FIX : {});
  } else {
    add('pdfa-id', 'archive', 'issue', 'Not identified as PDF/A', 'The metadata carries no PDF/A identification (pdfaid:part).',
      { fix: 'Use PDF to PDF/A to convert the file for long-term archiving.', fixTool: 'pdf-to-pdfa' });
  }
  if (outputIntents.length) {
    const missingProfile = outputIntentDicts.some(d => !d.has(lib.PDFName.of('DestOutputProfile')));
    add('output-intent', 'archive', 'ok', `Output intent: ${outputIntents.join('; ')}`,
      missingProfile ? 'At least one output intent names a condition without embedding its ICC profile.' : 'An ICC output profile is embedded.');
  } else {
    add('output-intent', 'archive', 'issue', 'No output intent', 'The file does not state which printing condition or colour profile it was prepared for.',
      { fix: 'Use PDF to PDF/A (adds an sRGB output intent), or export as PDF/X from the source program for print.', fixTool: 'pdf-to-pdfa' });
  }

  // ---- Accessibility --------------------------------------------------------
  const markInfo = ins.getDict(catalog, 'MarkInfo');
  const marked = ins.resolve(markInfo?.get(lib.PDFName.of('Marked'))) === lib.PDFBool.True;
  const structRoot = ins.getDict(catalog, 'StructTreeRoot');
  const hasStructTree = !!structRoot;
  const tagged = marked && hasStructTree;
  const figures = ins.scanStructureFigures(pageIndexByRef);
  const TAG_FIX = { fix: 'Re-export from the source program with "tagged PDF" switched on (Word: Options > Document structure tags). Tags cannot be added reliably afterwards.' };
  if (tagged && figures.elements > 0) {
    add('tagged', 'accessibility', 'ok', 'Tagged PDF', `The document is marked as tagged and has a structure tree (${plural(figures.elements, 'element')}). Tag quality and reading order were not judged.`);
  } else if (tagged) {
    add('tagged', 'accessibility', 'issue', 'Tagged, but the structure tree is empty', 'The file says it is tagged, yet no structure elements were found.', TAG_FIX);
  } else if (hasStructTree) {
    add('tagged', 'accessibility', 'issue', 'Structure tree present, but not marked as tagged', 'MarkInfo/Marked is not set, so assistive software may ignore the tags.', TAG_FIX);
  } else {
    add('tagged', 'accessibility', 'issue', 'Not tagged', 'There is no structure tree. Screen readers have to guess headings, reading order, lists and tables.', TAG_FIX);
  }

  const rawLang = ins.text(ins.get(catalog, 'Lang'));
  const language = !encrypted && rawLang && rawLang.trim() ? rawLang.trim() : null;
  if (encrypted && rawLang !== undefined) {
    add('language', 'accessibility', 'unknown', 'Document language not determined', ENCRYPTED_NOTE, DECRYPT_FIX);
  } else if (language) {
    add('language', 'accessibility', isValidLanguageTag(language) ? 'ok' : 'issue', `Language: ${language}`,
      isValidLanguageTag(language) ? 'Screen readers use this to pick the right voice.' : 'The value does not look like a language code such as en, en-GB or ur.',
      { fix: 'Use the "Set language" quick fix below.' });
  } else {
    add('language', 'accessibility', 'issue', 'No document language', 'Without a language, screen readers may read the text with the wrong pronunciation.',
      { fix: 'Use the "Set language" quick fix below.' });
  }

  let infoTitle: string | null = null;
  let titleReadable = !encrypted;
  try {
    const t = doc.getTitle();
    infoTitle = t && t.trim() ? t.trim() : null;
  } catch {
    titleReadable = false;
  }
  const title = encrypted ? null : infoTitle ?? xmpTitle;
  if (!titleReadable) {
    add('title', 'accessibility', 'unknown', 'Document title not determined', encrypted ? ENCRYPTED_NOTE : 'The title entry could not be read.', encrypted ? DECRYPT_FIX : {});
  } else if (title) {
    add('title', 'accessibility', 'ok', `Title: ${title.length > 80 ? `${title.slice(0, 77)}...` : title}`,
      infoTitle ? 'Set in the document properties.' : 'Set in the XMP metadata only; some viewers read the document properties instead.');
  } else {
    add('title', 'accessibility', 'issue', 'No document title', 'Viewers, search results and screen readers fall back to the file name.',
      { fix: 'Use the "Set title from file name" quick fix below, or Edit Metadata to type a title.', fixTool: 'edit-metadata' });
  }

  const viewerPrefs = ins.getDict(catalog, 'ViewerPreferences');
  const displayDocTitle = ins.resolve(viewerPrefs?.get(lib.PDFName.of('DisplayDocTitle'))) === lib.PDFBool.True;
  if (displayDocTitle) {
    add('display-doc-title', 'accessibility', 'ok', 'Title shown in the window bar', 'DisplayDocTitle is on.');
  } else {
    add('display-doc-title', 'accessibility', 'issue', 'Window bar shows the file name, not the title', 'DisplayDocTitle is off. Accessibility standards (PDF/UA) ask for the title to be shown.',
      { fix: 'Use the "Show title in window bar" quick fix below.' });
  }

  const bookmarkCount = ins.countOutlineItems();
  if (bookmarkCount > 0) {
    add('bookmarks', 'accessibility', 'ok', plural(bookmarkCount, 'bookmark'), 'The document has an outline for navigation.');
  } else if (pageCount > bookmarkPageThreshold) {
    add('bookmarks', 'accessibility', 'issue', 'No bookmarks', `The document has ${pageCount} pages (more than ${bookmarkPageThreshold}) but no outline, which makes it hard to navigate.`,
      { fix: 'Use Auto Generate Bookmarks, or Edit Bookmarks to add them by hand.', fixTool: 'bookmarks-auto-generator' });
  } else {
    add('bookmarks', 'accessibility', 'info', 'No bookmarks', `Not expected for a document of ${plural(pageCount, 'page')} (threshold: more than ${bookmarkPageThreshold}).`);
  }

  const contentImages = images.filter(i => !i.isMask && i.widthPx > 16 && i.heightPx > 16);
  if (figures.truncated) {
    add('alt-text', 'accessibility', 'unknown', 'Alternate text not fully determined', 'The structure tree is too large to walk completely.');
  } else if (figures.figures > 0 && figures.missingAlt > 0) {
    add('alt-text', 'accessibility', 'issue', `${figures.missingAlt} of ${plural(figures.figures, 'figure')} without alternate text`,
      (encrypted ? 'The file is encrypted, so text values may not have been readable. ' : '') + 'Screen readers can only announce "figure" for these.',
      { ...shortPages(figures.pages), fix: 'Add alt text to each picture in the source program (Word: right-click > View Alt Text) and export again.' });
  } else if (figures.figures > 0) {
    add('alt-text', 'accessibility', 'ok', `All ${plural(figures.figures, 'figure')} have alternate text`, 'Whether the descriptions are meaningful was not judged.');
  } else if (!hasStructTree && contentImages.length > 0) {
    add('alt-text', 'accessibility', 'issue', 'Images have no alternate text',
      `${plural(contentImages.length, 'image')} found, and without tags none of them can carry a description.`,
      { ...shortPages(contentImages.map(i => i.page)), fix: 'Add alt text in the source program and export as a tagged PDF.' });
  } else if (hasStructTree && contentImages.length > 0) {
    add('alt-text', 'accessibility', 'unknown', 'Alternate text not determined',
      `${plural(contentImages.length, 'image')} found but no Figure tags. The images may be marked as decoration, or may be untagged; this cannot be told apart here.`,
      shortPages(contentImages.map(i => i.page)));
  } else if (encrypted || unreadablePages.length) {
    add('alt-text', 'accessibility', 'unknown', 'Alternate text not determined', 'Page content could not be read, so it is not known whether there are images.', encrypted ? DECRYPT_FIX : {});
  } else {
    add('alt-text', 'accessibility', 'info', 'No images that need alternate text', 'No figures in the structure tree and no images on the pages.');
  }

  const OCR_FIX = { fix: 'Use OCR PDF to add a searchable text layer.', fixTool: 'ocr-pdf' };
  if (encrypted) {
    add('text-extractable', 'accessibility', 'unknown', 'Extractable text not determined', ENCRYPTED_NOTE, DECRYPT_FIX);
  } else if (imageOnlyPages.length) {
    add('text-extractable', 'accessibility', 'issue',
      imageOnlyPages.length === pageCount ? 'Scanned document: no text on any page' : `${plural(imageOnlyPages.length, 'page')} with images but no text`,
      'These pages look like scans: they cannot be searched, copied from or read aloud.' +
      (unreadablePages.length ? ` ${plural(unreadablePages.length, 'page')} could not be checked.` : ''),
      { ...shortPages(imageOnlyPages), ...OCR_FIX });
  } else if (unreadablePages.length) {
    add('text-extractable', 'accessibility', 'unknown', 'Extractable text not determined',
      `The content of ${plural(unreadablePages.length, 'page')} could not be decoded.`, shortPages(unreadablePages));
  } else if (pageCount > 0 && textPages === 0) {
    add('text-extractable', 'accessibility', 'info', 'No text and no images', 'The pages contain only vector graphics or are blank. If lettering is drawn as outlines it cannot be searched.');
  } else if (pageCount > 0) {
    add('text-extractable', 'accessibility', 'ok', `Text found on ${textPages} of ${plural(pageCount, 'page')}`,
      (emptyPages.length ? `${plural(emptyPages.length, 'page')} without text or images (blank or vector only). ` : '') +
      (invisibleOnlyPages ? `${plural(invisibleOnlyPages, 'page')} with an invisible text layer (already OCRed). ` : '') +
      'This confirms that text is present, not that every character maps to the right letter.',
      emptyPages.length ? shortPages(emptyPages) : {});
  }

  // ---- Summary --------------------------------------------------------------
  const summary: PreflightSummary = { pass: 0, info: 0, warn: 0, fail: 0, unknown: 0 };
  for (const item of items) summary[item.severity]++;
  const groupOrder = new Map(PREFLIGHT_GROUPS.map((g, i) => [g, i]));
  items.sort((a, b) => (groupOrder.get(a.group)! - groupOrder.get(b.group)!));

  progress(100, 'Complete!');
  return {
    fileName: file.name,
    fileSize: file.size,
    profile,
    minImageDpi,
    bookmarkPageThreshold,
    generatedAt: new Date().toISOString(),
    summary,
    verdict: summary.fail ? 'fail' : summary.warn ? 'warn' : 'pass',
    facts: {
      pdfVersion,
      encrypted,
      pageCount,
      title,
      language,
      displayDocTitle: displayDocTitle,
      tagged,
      hasStructTree,
      pdfaPart,
      pdfaConformance,
      pdfuaPart,
      outputIntents,
      bookmarkCount,
      annotationCount,
      formFieldCount: form.fields,
      javascriptCount: actions.javascript,
      launchActionCount: actions.launch,
      embeddedFileCount: actions.embeddedFiles,
      colorSpaces: spaceNames,
      transparencyPages,
      imageOnlyPages,
      textPages,
    },
    pageSizes,
    fonts,
    images,
    items,
    quickFixes: {
      title: !encrypted && !infoTitle,
      language: !encrypted && !(language && isValidLanguageTag(language)),
      displayDocTitle: !encrypted && !displayDocTitle,
    },
    limitations: [
      'This is a set of practical checks, not a certified PDF/A, PDF/X or PDF/UA validation.',
      'Image resolution is measured from page content and form XObjects; images inside patterns, Type 3 fonts and annotation appearances are not measured.',
      'Tagging is detected, but tag quality, reading order, table structure and colour contrast are not judged.',
      'Text is detected from text operators; correct character mapping is not verified.',
    ],
  };
}

// ---------------------------------------------------------------------------
// Quick fixes
// ---------------------------------------------------------------------------

function failure(code: PDFErrorCode, message: string, details?: string): ProcessOutput {
  return { success: false, error: { code, category: ERROR_CODE_CATEGORY[code], message, details, recoverable: true } };
}

/** Apply title / language / DisplayDocTitle and return the fixed PDF. */
export async function applyQuickFixes(file: File, fixes: QuickFixOptions): Promise<ProcessOutput> {
  const title = fixes.title?.trim();
  const language = fixes.language?.trim();
  if (!title && !language && !fixes.displayDocTitle) {
    return failure(PDFErrorCode.INVALID_OPTIONS, 'Choose at least one fix to apply.');
  }
  if (language && !isValidLanguageTag(language)) {
    return failure(PDFErrorCode.INVALID_OPTIONS, 'Enter a language code such as en, en-GB or ur.');
  }
  try {
    const lib = await loadPdfLib();
    let doc: PDFDocument;
    try {
      doc = await lib.PDFDocument.load(new Uint8Array(await file.arrayBuffer()), { updateMetadata: false });
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Unknown error';
      if (/encrypt/i.test(detail)) {
        return failure(PDFErrorCode.PDF_ENCRYPTED, 'The file is encrypted. Use Decrypt PDF first, then apply the fixes.', detail);
      }
      return failure(PDFErrorCode.PROCESSING_FAILED, 'The file could not be read as a PDF.', detail);
    }
    const applied: string[] = [];
    if (title) {
      doc.setTitle(title, { showInWindowTitleBar: fixes.displayDocTitle === true });
      applied.push('title');
    }
    if (language) {
      doc.setLanguage(language);
      applied.push('language');
    }
    if (fixes.displayDocTitle) {
      doc.catalog.getOrCreateViewerPreferences().setDisplayDocTitle(true);
      applied.push('displayDocTitle');
    }
    const bytes = await doc.save({ useObjectStreams: true });
    return {
      success: true,
      result: new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }),
      filename: file.name.replace(/\.pdf$/i, '') + '_fixed.pdf',
      metadata: { applied },
    };
  } catch (error) {
    return failure(PDFErrorCode.PROCESSING_FAILED, 'Failed to apply the fixes.', error instanceof Error ? error.message : 'Unknown error');
  }
}

// ---------------------------------------------------------------------------
// Report export
// ---------------------------------------------------------------------------

export const PROFILE_LABELS: Record<PreflightProfile, string> = {
  screen: 'Screen / Office',
  print: 'Print',
  archive: 'Archive (PDF/A hints)',
  accessibility: 'Accessibility',
};

export const GROUP_LABELS: Record<PreflightGroup, string> = {
  document: 'Document',
  pages: 'Pages',
  fonts: 'Fonts',
  images: 'Images',
  color: 'Colour and transparency',
  security: 'Active content',
  interactive: 'Annotations and forms',
  archive: 'Archiving (PDF/A)',
  accessibility: 'Accessibility',
};

export const SEVERITY_LABELS: Record<PreflightSeverity, string> = {
  fail: 'Error',
  warn: 'Warning',
  unknown: 'Not determined',
  info: 'Info',
  pass: 'Pass',
};

/** "1-3, 7, 9-12" */
export function formatPageList(pages: number[] | undefined, total?: number): string {
  if (!pages || pages.length === 0) return '';
  const sorted = Array.from(new Set(pages)).sort((a, b) => a - b);
  const parts: string[] = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i <= sorted.length; i++) {
    const current = sorted[i];
    if (current === prev + 1) {
      prev = current;
      continue;
    }
    parts.push(start === prev ? `${start}` : `${start}-${prev}`);
    start = prev = current;
  }
  const more = total && total > sorted.length ? ` and ${total - sorted.length} more` : '';
  return parts.join(', ') + more;
}

export function reportToJson(report: PreflightReport): string {
  return JSON.stringify(report, null, 2);
}

function esc(text: string | number | null | undefined): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Self-contained, printable HTML report (light theme). */
export function reportToHtml(report: PreflightReport): string {
  const colors: Record<PreflightSeverity, string> = {
    fail: '#b91c1c', warn: '#b45309', unknown: '#6d28d9', info: '#1d4ed8', pass: '#15803d',
  };
  const badge = (s: PreflightSeverity) =>
    `<span class="badge" style="color:${colors[s]};border-color:${colors[s]}">${esc(SEVERITY_LABELS[s])}</span>`;
  const groups = PREFLIGHT_GROUPS.map(group => {
    const rows = report.items.filter(i => i.group === group);
    if (!rows.length) return '';
    return `<h2>${esc(GROUP_LABELS[group])}</h2><table><thead><tr><th style="width:120px">Result</th><th>Check</th><th style="width:130px">Pages</th></tr></thead><tbody>${rows
      .map(i => `<tr><td>${badge(i.severity)}</td><td><strong>${esc(i.title)}</strong><div class="detail">${esc(i.detail)}</div>${
        i.fix ? `<div class="fix">How to fix: ${esc(i.fix)}</div>` : ''
      }</td><td>${esc(formatPageList(i.pages, i.pagesTotal))}</td></tr>`)
      .join('')}</tbody></table>`;
  }).join('');
  const fonts = report.fonts.length
    ? `<h2>Fonts (${report.fonts.length})</h2><table><thead><tr><th>Font</th><th>Type</th><th>Embedded</th><th>Subset</th><th>Pages</th></tr></thead><tbody>${report.fonts
        .map(f => `<tr><td>${esc(f.name)}</td><td>${esc(f.type)}</td><td>${f.embedded ? 'Yes' : '<strong style="color:#b91c1c">No</strong>'}</td><td>${f.subset ? 'Yes' : 'No'}</td><td>${esc(formatPageList(f.pages))}</td></tr>`)
        .join('')}</tbody></table>`
    : '';
  const shown = report.images.slice(0, 500);
  const images = shown.length
    ? `<h2>Images (${report.images.length})</h2><table><thead><tr><th>Page</th><th>Pixels</th><th>Placed size</th><th>Effective dpi</th><th>Colour</th></tr></thead><tbody>${shown
        .map(i => `<tr><td>${i.page}</td><td>${i.widthPx} x ${i.heightPx}</td><td>${
          i.placedWidthPt === null || i.placedHeightPt === null ? 'not determined' : `${Math.round((i.placedWidthPt / 72) * 25.4)} x ${Math.round((i.placedHeightPt / 72) * 25.4)} mm`
        }</td><td>${i.dpi === null ? 'not determined' : i.dpi < report.minImageDpi && !i.isMask ? `<strong style="color:#b91c1c">${i.dpi}</strong>` : i.dpi}</td><td>${esc(i.colorSpace)}</td></tr>`)
        .join('')}</tbody></table>${report.images.length > shown.length ? `<p class="detail">First ${shown.length} of ${report.images.length} images shown.</p>` : ''}`
    : '';
  const s = report.summary;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Preflight report - ${esc(report.fileName)}</title>
<style>
body{font-family:system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;color:#1f2937;background:#f5f6f8;margin:0;padding:24px;line-height:1.45}
main{max-width:960px;margin:0 auto;background:#fff;border:1px solid #e2e5ea;border-radius:12px;padding:28px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:28px 0 8px;padding-bottom:6px;border-bottom:2px solid #e2e5ea}
.meta{color:#5b6472;font-size:13px}
.summary{display:flex;flex-wrap:wrap;gap:10px;margin:18px 0}
.summary div{flex:1 1 110px;border:1px solid #e2e5ea;border-radius:10px;padding:10px 12px;background:#fafbfc}
.summary b{display:block;font-size:22px}
table{width:100%;border-collapse:collapse;font-size:13px}
th{text-align:left;background:#f1f3f6;padding:7px 8px;border:1px solid #e2e5ea}
td{padding:7px 8px;border:1px solid #e2e5ea;vertical-align:top;word-break:break-word}
.badge{display:inline-block;border:1px solid;border-radius:999px;padding:1px 9px;font-size:12px;font-weight:600;white-space:nowrap}
.detail{color:#4b5563;margin-top:2px}.fix{margin-top:4px;color:#0f5132;background:#eef8f1;border-radius:6px;padding:4px 8px}
ul{font-size:13px;color:#4b5563}
@media print{body{background:#fff;padding:0}main{border:0;padding:0;max-width:none}tr{page-break-inside:avoid}h2{page-break-after:avoid}}
</style></head><body><main>
<h1>Preflight &amp; accessibility report</h1>
<div class="meta">${esc(report.fileName)} &middot; ${esc((report.fileSize / 1024 / 1024).toFixed(2))} MB &middot; ${report.facts.pageCount} pages &middot; Profile: ${esc(PROFILE_LABELS[report.profile])} &middot; Image threshold: ${report.minImageDpi} dpi &middot; ${esc(report.generatedAt.replace('T', ' ').slice(0, 16))} UTC</div>
<div class="summary">
<div><b style="color:${colors.fail}">${s.fail}</b>Errors</div>
<div><b style="color:${colors.warn}">${s.warn}</b>Warnings</div>
<div><b style="color:${colors.unknown}">${s.unknown}</b>Not determined</div>
<div><b style="color:${colors.pass}">${s.pass}</b>Passed</div>
<div><b style="color:${colors.info}">${s.info}</b>Info</div>
</div>
${groups}${fonts}${images}
<h2>Limits of this report</h2><ul>${report.limitations.map(l => `<li>${esc(l)}</li>`).join('')}</ul>
</main></body></html>`;
}

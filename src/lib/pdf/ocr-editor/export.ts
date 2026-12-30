/**
 * OCR Editor — exports
 *
 * Builds the output files from corrected page models:
 *  - searchable PDF (page image or original page + invisible text layer)
 *  - plain text
 *  - Word (.docx, minimal OOXML package written with JSZip)
 *  - CSV for areas typed "table"
 */

import { INVISIBLE_TEXT_FONT_FEATURES } from '@/lib/pdf/tesseract-assets';
import { loadPdfLib } from '../loader';
import {
  type OcrEdBlock,
  type OcrEdPage,
  blockToTable,
  getBlockParagraphs,
  getPageTables,
  getPageText,
  isRtlText,
} from './model';

// ---------------------------------------------------------------------------
// Plain text
// ---------------------------------------------------------------------------

export interface TextExportOptions {
  /** Separator written between pages (default: a form feed on its own line) */
  pageSeparator?: string;
}

/** Plain text of all pages in reading order */
export function buildPlainText(
  pages: Array<OcrEdPage | null | undefined>,
  options: TextExportOptions = {}
): string {
  const separator = options.pageSeparator ?? '\n\n\f\n';
  return pages
    .filter((p): p is OcrEdPage => !!p)
    .map(getPageText)
    .join(separator);
}

export function buildTextBlob(
  pages: Array<OcrEdPage | null | undefined>,
  options: TextExportOptions = {}
): Blob {
  const text = buildPlainText(pages, options).replace(/\r?\n/g, '\r\n');
  return new Blob([text], { type: 'text/plain;charset=utf-8' });
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

export function csvEscape(value: string): string {
  return /[",\r\n]/.test(value) || /^\s|\s$/.test(value)
    ? `"${value.replace(/"/g, '""')}"`
    : value;
}

export function tableToCsv(rows: string[][]): string {
  return rows.map(row => row.map(csvEscape).join(',')).join('\r\n');
}

/**
 * CSV of every table area on the given pages. Tables are separated by an empty
 * row. Returns an empty string when there is no table.
 */
export function buildTablesCsv(pages: Array<OcrEdPage | null | undefined>): string {
  const tables: string[] = [];
  for (const page of pages) {
    if (!page) continue;
    for (const rows of getPageTables(page)) tables.push(tableToCsv(rows));
  }
  return tables.join('\r\n\r\n');
}

/** CSV blob with a UTF-8 byte order mark so spreadsheet apps detect the encoding */
export function buildCsvBlob(pages: Array<OcrEdPage | null | undefined>): Blob {
  return new Blob(['\uFEFF' + buildTablesCsv(pages)], { type: 'text/csv;charset=utf-8' });
}

export function countTables(pages: Array<OcrEdPage | null | undefined>): number {
  return pages.reduce((acc, p) => acc + (p ? getPageTables(p).length : 0), 0);
}

// ---------------------------------------------------------------------------
// DOCX
// ---------------------------------------------------------------------------

/** Escape text for XML and drop characters XML 1.0 does not allow */
export function xmlEscape(text: string): string {
  return text
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function docxParagraph(text: string): string {
  const rtl = isRtlText(text);
  const pPr = rtl ? '<w:pPr><w:bidi/></w:pPr>' : '';
  const rPr = rtl ? '<w:rPr><w:rtl/></w:rPr>' : '';
  return `<w:p>${pPr}<w:r>${rPr}<w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r></w:p>`;
}

const DOCX_TEXT_WIDTH_TWIPS = 9026; // A4 width minus 1 inch margins

function docxTable(rows: string[][]): string {
  const columnCount = rows.reduce((max, r) => Math.max(max, r.length), 0);
  if (columnCount === 0) return '';
  const colWidth = Math.floor(DOCX_TEXT_WIDTH_TWIPS / columnCount);
  const border = (side: string) =>
    `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="808080"/>`;
  const grid = Array.from({ length: columnCount }, () => `<w:gridCol w:w="${colWidth}"/>`).join('');
  const body = rows
    .map(row => {
      const cells = Array.from({ length: columnCount }, (_, i) => {
        const text = row[i] || '';
        return `<w:tc><w:tcPr><w:tcW w:w="${colWidth}" w:type="dxa"/></w:tcPr>${docxParagraph(text)}</w:tc>`;
      }).join('');
      return `<w:tr>${cells}</w:tr>`;
    })
    .join('');
  return (
    '<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>' +
    ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(border).join('') +
    `</w:tblBorders></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${body}</w:tbl><w:p/>`
  );
}

function docxBlock(block: OcrEdBlock): string {
  if (block.type === 'picture') return '';
  if (block.type === 'table') return docxTable(blockToTable(block));
  return getBlockParagraphs(block).map(docxParagraph).join('');
}

/** The `word/document.xml` part for the given pages (a page break between pages) */
export function buildDocxDocumentXml(pages: Array<OcrEdPage | null | undefined>): string {
  const pageBreak = '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';
  const body = pages
    .filter((p): p is OcrEdPage => !!p)
    .map(page => page.blocks.map(docxBlock).join(''))
    .join(pageBreak);

  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    `<w:body>${body || '<w:p/>'}` +
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
    '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/>' +
    '</w:sectPr></w:body></w:document>'
  );
}

const DOCX_CONTENT_TYPES =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
  '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
  '</Types>';

const DOCX_ROOT_RELS =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
  '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
  '</Relationships>';

const DOCX_DOCUMENT_RELS =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
  '</Relationships>';

const DOCX_STYLES =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
  '<w:docDefaults><w:rPrDefault><w:rPr>' +
  '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="SimSun" w:cs="Arial"/>' +
  '<w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault>' +
  '<w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="259" w:lineRule="auto"/></w:pPr></w:pPrDefault>' +
  '</w:docDefaults>' +
  '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
  '</w:styles>';

export interface DocxExportOptions {
  title?: string;
}

/** Word document (as zip bytes) with paragraphs and tables in reading order */
export async function buildDocxBytes(
  pages: Array<OcrEdPage | null | undefined>,
  options: DocxExportOptions = {}
): Promise<Uint8Array> {
  const JSZipModule = await import('jszip');
  const JSZip = (JSZipModule as any).default || JSZipModule;
  const zip = new JSZip();

  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const core =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ' +
    'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    `<dc:title>${xmlEscape(options.title || '')}</dc:title>` +
    `<dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created>` +
    `<dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified>` +
    '</cp:coreProperties>';

  zip.file('[Content_Types].xml', DOCX_CONTENT_TYPES);
  zip.file('_rels/.rels', DOCX_ROOT_RELS);
  zip.file('docProps/core.xml', core);
  zip.file('word/document.xml', buildDocxDocumentXml(pages));
  zip.file('word/styles.xml', DOCX_STYLES);
  zip.file('word/_rels/document.xml.rels', DOCX_DOCUMENT_RELS);

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

export const DOCX_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

export async function buildDocxBlob(
  pages: Array<OcrEdPage | null | undefined>,
  options: DocxExportOptions = {}
): Promise<Blob> {
  const bytes = await buildDocxBytes(pages, options);
  return new Blob([bytes as unknown as BlobPart], { type: DOCX_MIME });
}

// ---------------------------------------------------------------------------
// Searchable PDF
// ---------------------------------------------------------------------------

export interface SearchablePdfImage {
  bytes: Uint8Array;
  format: 'jpeg' | 'png';
}

export interface SearchablePdfPage {
  /** Corrected OCR result; null/undefined leaves the page without a text layer */
  model?: OcrEdPage | null;
  /** Page size in PDF points (used when the page is built from its image) */
  widthPt: number;
  heightPt: number;
  /**
   * Zero-based page of `sourcePdf` to reuse as the page background. Only valid
   * when the recognised raster has the same geometry as that page (not rotated
   * or deskewed afterwards).
   */
  sourcePageIndex?: number;
  /** Page image, used when the original page is not reused */
  getImage?: () => Promise<SearchablePdfImage | null>;
}

export type UnicodeFontKind = 'cjk' | 'arabic';

export interface SearchablePdfOptions {
  /** Original PDF bytes, when pages reference it through `sourcePageIndex` */
  sourcePdf?: Uint8Array | null;
  title?: string;
  languages?: string[];
  /**
   * Loads a Unicode font for text the standard font cannot encode.
   * Defaults to fetching the fonts shipped in /fonts (the same ones the OCR tool uses).
   */
  loadFont?: (kind: UnicodeFontKind) => Promise<ArrayBuffer | Uint8Array | null>;
  onProgress?: (done: number, total: number) => void;
}

const FONT_URLS: Record<UnicodeFontKind, string> = {
  cjk: '/fonts/NotoSansSC-Regular.ttf',
  arabic: '/fonts/NotoNaskhArabic-Regular.ttf',
};

async function fetchUnicodeFont(kind: UnicodeFontKind): Promise<ArrayBuffer | null> {
  if (typeof fetch !== 'function') return null;
  try {
    const res = await fetch(FONT_URLS[kind]);
    return res.ok ? await res.arrayBuffer() : null;
  } catch {
    return null;
  }
}

/**
 * Searchable PDF: each page shows the original page (or its image) and carries
 * an invisible text layer built from the corrected words at their boxes.
 */
export async function buildSearchablePdf(
  pages: SearchablePdfPage[],
  options: SearchablePdfOptions = {}
): Promise<Uint8Array> {
  const pdfLib = await loadPdfLib();
  const { PDFDocument, StandardFonts, rgb } = pdfLib;
  const out = await PDFDocument.create();

  let source: any = null;
  if (options.sourcePdf && pages.some(p => typeof p.sourcePageIndex === 'number')) {
    try {
      source = await PDFDocument.load(options.sourcePdf, { ignoreEncryption: true });
    } catch {
      source = null; // fall back to page images
    }
  }

  const helvetica = await out.embedFont(StandardFonts.Helvetica);
  const loadFont = options.loadFont || fetchUnicodeFont;
  const unicodeFonts: Partial<Record<UnicodeFontKind, any>> = {};
  let fontkitRegistered = false;

  const getUnicodeFont = async (kind: UnicodeFontKind): Promise<any> => {
    if (kind in unicodeFonts) return unicodeFonts[kind];
    unicodeFonts[kind] = null;
    try {
      const data = await loadFont(kind);
      if (data) {
        if (!fontkitRegistered) {
          const fontkit = await import('@pdf-lib/fontkit');
          out.registerFontkit((fontkit as any).default || fontkit);
          fontkitRegistered = true;
        }
        unicodeFonts[kind] = await out.embedFont(data, {
          subset: true,
          ...(kind === 'arabic' ? { features: INVISIBLE_TEXT_FONT_FEATURES } : {}),
        });
      }
    } catch (err) {
      console.warn('[OCR Editor] Unicode font not available for the text layer', err);
      unicodeFonts[kind] = null;
    }
    return unicodeFonts[kind];
  };

  /** Pick a font that can encode the text; null when none can */
  const pickFont = async (text: string): Promise<any> => {
    try {
      helvetica.encodeText(text);
      return helvetica;
    } catch {
      // not WinAnsi
    }
    const order: UnicodeFontKind[] = isRtlText(text) ? ['arabic', 'cjk'] : ['cjk', 'arabic'];
    for (const kind of order) {
      const font = await getUnicodeFont(kind);
      if (!font) continue;
      try {
        const glyphs = font.getCharacterSet ? new Set<number>(font.getCharacterSet()) : null;
        if (!glyphs || Array.from(text).every(ch => glyphs.has(ch.codePointAt(0) as number))) {
          return font;
        }
      } catch {
        return font;
      }
    }
    return null;
  };

  for (let i = 0; i < pages.length; i++) {
    const spec = pages[i];
    let page: any = null;
    // Area of the page (PDF user space) that the recognised raster covers
    let area = { x: 0, y: 0, width: spec.widthPt, height: spec.heightPt };

    if (source && typeof spec.sourcePageIndex === 'number') {
      const idx = spec.sourcePageIndex;
      if (idx >= 0 && idx < source.getPageCount()) {
        const rotation = ((source.getPage(idx).getRotation().angle % 360) + 360) % 360;
        // A rotated page's raster no longer maps 1:1 onto user space: use its image.
        if (rotation === 0 || !spec.getImage) {
          const [copied] = await out.copyPages(source, [idx]);
          page = out.addPage(copied);
          const crop = page.getCropBox();
          area = { x: crop.x, y: crop.y, width: crop.width, height: crop.height };
        }
      }
    }

    if (!page) {
      page = out.addPage([spec.widthPt, spec.heightPt]);
      const image = spec.getImage ? await spec.getImage() : null;
      if (image) {
        const embedded =
          image.format === 'png' ? await out.embedPng(image.bytes) : await out.embedJpg(image.bytes);
        page.drawImage(embedded, { x: 0, y: 0, width: spec.widthPt, height: spec.heightPt });
      }
    }

    const model = spec.model;
    if (model && model.width > 0 && model.height > 0) {
      const sx = area.width / model.width;
      const sy = area.height / model.height;

      for (const block of model.blocks) {
        if (block.type === 'picture') continue;
        for (const line of block.lines) {
          const lineHeight = Math.max(1, (line.bbox.y1 - line.bbox.y0) * sy);
          // Baseline: a little above the bottom of the line box (room for descenders)
          const baseline = area.y + area.height - line.bbox.y1 * sy + lineHeight * 0.22;

          for (const word of line.words) {
            const text = word.text.trim();
            if (!text) continue;
            const font = await pickFont(text);
            if (!font) continue;

            const boxWidth = Math.max(1, (word.bbox.x1 - word.bbox.x0) * sx);
            let size = lineHeight * 0.8;
            try {
              // Fit the glyph run to the word box so selections line up with the image
              const widthAtOne = font.widthOfTextAtSize(text, 1);
              if (widthAtOne > 0) {
                size = Math.min(lineHeight * 1.3, Math.max(lineHeight * 0.4, boxWidth / widthAtOne));
              }
            } catch {
              // keep the height-based size
            }
            size = Math.max(2, Math.min(144, size));

            try {
              page.drawText(text, {
                x: area.x + word.bbox.x0 * sx,
                y: baseline,
                size,
                font,
                color: rgb(0, 0, 0),
                opacity: 0,
              });
            } catch {
              // skip a word that cannot be encoded
            }
          }
        }
      }
    }

    options.onProgress?.(i + 1, pages.length);
  }

  if (options.title) out.setTitle(options.title);
  out.setSubject('OCR processed document with a corrected invisible text layer');
  out.setKeywords(['OCR', 'searchable', ...(options.languages || [])]);

  const bytes = await out.save({ useObjectStreams: true });
  return new Uint8Array(bytes);
}

export async function buildSearchablePdfBlob(
  pages: SearchablePdfPage[],
  options: SearchablePdfOptions = {}
): Promise<Blob> {
  const bytes = await buildSearchablePdf(pages, options);
  return new Blob([bytes as unknown as BlobPart], { type: 'application/pdf' });
}

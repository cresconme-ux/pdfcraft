/**
 * Measure & Take-off — exports: CSV, XLSX (minimal OOXML written with JSZip)
 * and burning the measurements into the PDF with pdf-lib.
 */

import {
  buildRows,
  countNumbers,
  formatMeasure,
  markupOutline,
  measureMarkup,
  scaleForPage,
  takeoffTotals,
  centroid,
  midpoint,
  type Markup,
  type MarkupRow,
  type MeasureScale,
  type Pt,
  type ScaleSet,
  type TotalRow,
} from './geometry';

export type Cell = string | number | null | undefined;

export const MARKUP_HEADERS = [
  '#',
  'Page',
  'Type',
  'Label',
  'Quantity',
  'Unit',
  'Perimeter',
  'Perimeter unit',
  'Depth',
  'Depth unit',
  'Volume',
  'Volume unit',
  'Colour',
];

export const TOTAL_HEADERS = ['Label', 'Measure', 'Quantity', 'Unit'];

const TYPE_NAMES: Record<Markup['type'], string> = {
  length: 'Length',
  polylength: 'Polylength',
  area: 'Area',
  rect: 'Rectangle',
  count: 'Count',
};

const KIND_NAMES: Record<TotalRow['kind'], string> = {
  length: 'Length',
  area: 'Area',
  perimeter: 'Perimeter',
  volume: 'Volume',
  count: 'Count',
};

function rowCells(r: MarkupRow): Cell[] {
  return [
    r.index,
    r.page,
    TYPE_NAMES[r.type],
    r.label,
    r.quantity,
    r.unit,
    r.perimeter,
    r.perimeterUnit,
    r.depth,
    r.depthUnit,
    r.volume,
    r.volumeUnit,
    r.color,
  ];
}

function totalCells(t: TotalRow): Cell[] {
  return [t.label, KIND_NAMES[t.kind], t.quantity, t.unit];
}

export interface ExportTables {
  markups: Cell[][];
  totals: Cell[][];
}

/** Header + data rows for both sheets. */
export function buildExportTables(markups: Markup[], scale: MeasureScale | ScaleSet): ExportTables {
  return {
    markups: [MARKUP_HEADERS, ...buildRows(markups, scale).map(rowCells)],
    totals: [TOTAL_HEADERS, ...takeoffTotals(markups, scale).map(totalCells)],
  };
}

/* ------------------------------------------------------------------ */
/* CSV                                                                 */
/* ------------------------------------------------------------------ */

function csvCell(value: Cell): string {
  if (value === null || value === undefined) return '';
  let text = String(value);
  // Neutralise spreadsheet formula injection in user-typed labels.
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text)) text = `"${text.replace(/"/g, '""')}"`;
  return text;
}

function csvLines(rows: Cell[][]): string[] {
  return rows.map((r) => r.map(csvCell).join(','));
}

/** CSV text: the markups table, a blank line, then totals grouped by label. */
export function exportMarkupsToCsv(markups: Markup[], scale: MeasureScale | ScaleSet): string {
  const tables = buildExportTables(markups, scale);
  const lines = [...csvLines(tables.markups), '', 'Totals', ...csvLines(tables.totals)];
  return lines.join('\r\n') + '\r\n';
}

/** CSV as a Blob with a UTF-8 BOM so Excel opens accented labels correctly. */
export function csvBlob(csv: string): Blob {
  return new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' });
}

/* ------------------------------------------------------------------ */
/* XLSX                                                                */
/* ------------------------------------------------------------------ */

function xmlEscape(text: string): string {
  return text
    .replace(/[^\x09\x0A\x0D\x20-\uD7FF\uE000-\uFFFD]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function columnName(index: number): string {
  let n = index + 1;
  let name = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    name = String.fromCharCode(65 + rem) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
}

/** Worksheet XML for a table; the first row is styled as a bold header. */
export function sheetXml(rows: Cell[][], columnWidths?: number[]): string {
  const cols = columnWidths?.length
    ? `<cols>${columnWidths
        .map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`)
        .join('')}</cols>`
    : '';
  const body = rows
    .map((row, r) => {
      const cells = row
        .map((value, c) => {
          if (value === null || value === undefined || value === '') return '';
          const ref = `${columnName(c)}${r + 1}`;
          const style = r === 0 ? ' s="1"' : '';
          if (typeof value === 'number' && Number.isFinite(value)) {
            return `<c r="${ref}"${style}><v>${value}</v></c>`;
          }
          return `<c r="${ref}"${style} t="inlineStr"><is><t xml:space="preserve">${xmlEscape(
            String(value)
          )}</t></is></c>`;
        })
        .join('');
      return `<row r="${r + 1}">${cells}</row>`;
    })
    .join('');
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    cols +
    `<sheetData>${body}</sheetData>` +
    '</worksheet>'
  );
}

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** Build the .xlsx package bytes (sheets "Markups" and "Totals"). */
export async function buildXlsxBytes(
  markups: Markup[],
  scale: MeasureScale | ScaleSet
): Promise<Uint8Array> {
  const JSZip = (await import('jszip')).default;
  const tables = buildExportTables(markups, scale);
  const zip = new JSZip();

  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      '</Types>'
  );
  zip.file(
    '_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '</Relationships>'
  );
  zip.file(
    'xl/workbook.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<sheets><sheet name="Markups" sheetId="1" r:id="rId1"/><sheet name="Totals" sheetId="2" r:id="rId2"/></sheets>' +
      '</workbook>'
  );
  zip.file(
    'xl/_rels/workbook.xml.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>' +
      '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
      '</Relationships>'
  );
  zip.file(
    'xl/styles.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
      '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
      '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>' +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
      '</styleSheet>'
  );
  zip.file(
    'xl/worksheets/sheet1.xml',
    sheetXml(tables.markups, [6, 7, 13, 28, 12, 8, 12, 14, 9, 11, 12, 12, 10])
  );
  zip.file('xl/worksheets/sheet2.xml', sheetXml(tables.totals, [28, 12, 14, 8]));

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

export async function exportMarkupsToXlsx(
  markups: Markup[],
  scale: MeasureScale | ScaleSet
): Promise<Blob> {
  const bytes = await buildXlsxBytes(markups, scale);
  return new Blob([bytes as BlobPart], { type: XLSX_MIME });
}

/* ------------------------------------------------------------------ */
/* PDF                                                                 */
/* ------------------------------------------------------------------ */

export interface PageBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function normalizeRotation(angle: number): 0 | 90 | 180 | 270 {
  const a = ((Math.round(angle / 90) * 90) % 360 + 360) % 360;
  return a as 0 | 90 | 180 | 270;
}

/**
 * Convert a view point (pdf.js viewport at scale 1: origin top-left of the
 * displayed page, y down) into PDF user space (origin bottom-left, y up),
 * honouring the CropBox offset and the page /Rotate value. This is the exact
 * inverse of the pdf.js PageViewport transform.
 */
export function viewToPdfPoint(p: Pt, box: PageBox, rotation: number): Pt {
  switch (normalizeRotation(rotation)) {
    case 90:
      return { x: box.x + p.y, y: box.y + p.x };
    case 180:
      return { x: box.x + box.width - p.x, y: box.y + p.y };
    case 270:
      return { x: box.x + box.width - p.y, y: box.y + box.height - p.x };
    default:
      return { x: box.x + p.x, y: box.y + box.height - p.y };
  }
}

/** Inverse of {@link viewToPdfPoint}. */
export function pdfToViewPoint(p: Pt, box: PageBox, rotation: number): Pt {
  switch (normalizeRotation(rotation)) {
    case 90:
      return { x: p.y - box.y, y: p.x - box.x };
    case 180:
      return { x: box.x + box.width - p.x, y: p.y - box.y };
    case 270:
      return { x: box.y + box.height - p.y, y: box.x + box.width - p.x };
    default:
      return { x: p.x - box.x, y: box.y + box.height - p.y };
  }
}

export function hexToRgb01(hex: string): { r: number; g: number; b: number } {
  let h = hex.trim().replace(/^#/, '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  if (!/^[0-9a-fA-F]{6}$/.test(h)) return { r: 0.88, g: 0.11, b: 0.28 };
  return {
    r: parseInt(h.slice(0, 2), 16) / 255,
    g: parseInt(h.slice(2, 4), 16) / 255,
    b: parseInt(h.slice(4, 6), 16) / 255,
  };
}

/** Text shown next to a markup: "Label: value" (count markers show their number). */
export function markupLabelText(m: Markup, scale: MeasureScale, countNumber?: number): string {
  if (m.type === 'count') return String(countNumber ?? 1);
  const value = formatMeasure(measureMarkup(m, scale), scale.unit);
  return m.label ? `${m.label}: ${value}` : value;
}

/** Where the value label is anchored, in view points. */
export function markupLabelAnchor(m: Markup): Pt {
  if (m.type === 'length' && m.points.length >= 2) return midpoint(m.points[0], m.points[1]);
  if (m.type === 'polylength' && m.points.length >= 2) {
    const i = Math.floor((m.points.length - 1) / 2);
    return midpoint(m.points[i], m.points[i + 1]);
  }
  if (m.type === 'area' || m.type === 'rect') return centroid(markupOutline(m));
  return m.points[0] ?? { x: 0, y: 0 };
}

/** Read a Blob/File fully (falls back to FileReader where Blob.arrayBuffer is missing). */
export function blobToArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error ?? new Error('Could not read file'));
    reader.readAsArrayBuffer(blob);
  });
}

export interface SavePdfOptions {
  /** Line width in points. */
  lineWidth?: number;
  /** Label font size in points. */
  fontSize?: number;
}

/**
 * Draw every measurement (lines, polygons, count markers and value labels)
 * onto the pages of the PDF and return the new document as a Blob.
 */
export async function saveMeasurementsToPdf(
  file: File | Blob | ArrayBuffer | Uint8Array,
  measurements: Markup[],
  scale: MeasureScale | ScaleSet,
  options: SavePdfOptions = {}
): Promise<Blob> {
  const { PDFDocument, StandardFonts, rgb, degrees } = await import('pdf-lib');
  const source =
    file instanceof Uint8Array || file instanceof ArrayBuffer ? file : await blobToArrayBuffer(file);
  const pdf = await PDFDocument.load(source, { ignoreEncryption: true });
  const font = await pdf.embedFont(StandardFonts.HelveticaBold);
  const charset = new Set(font.getCharacterSet());
  const safeText = (text: string) =>
    Array.from(text)
      .map((ch) => (charset.has(ch.codePointAt(0) ?? 0) ? ch : '?'))
      .join('');

  const pages = pdf.getPages();
  const lineWidth = options.lineWidth ?? 1.5;
  const fontSize = options.fontSize ?? 8;
  const numbers = countNumbers(measurements);

  for (const m of measurements) {
    const page = pages[m.page - 1];
    if (!page || m.points.length === 0) continue;
    const crop = page.getCropBox();
    const box: PageBox = { x: crop.x, y: crop.y, width: crop.width, height: crop.height };
    const rotation = normalizeRotation(page.getRotation().angle);
    const toPdf = (p: Pt) => viewToPdfPoint(p, box, rotation);
    const s = scaleForPage(scale, m.page);
    const c = hexToRgb01(m.color);
    const color = rgb(c.r, c.g, c.b);
    const rad = (rotation * Math.PI) / 180;
    // Unit vectors of "screen right" and "screen up" expressed in PDF user space.
    const right = { x: Math.cos(rad), y: Math.sin(rad) };
    const up = { x: -Math.sin(rad), y: Math.cos(rad) };

    const drawLabel = (text: string, anchorView: Pt, textColor = color, background = true) => {
      const t = safeText(text);
      if (!t) return;
      const a = toPdf(anchorView);
      const w = font.widthOfTextAtSize(t, fontSize);
      const pad = 2;
      // Centre the text on the anchor.
      const ox = a.x - right.x * (w / 2) - up.x * (fontSize * 0.35);
      const oy = a.y - right.y * (w / 2) - up.y * (fontSize * 0.35);
      if (background) {
        page.drawRectangle({
          x: ox - right.x * pad - up.x * pad,
          y: oy - right.y * pad - up.y * pad,
          width: w + pad * 2,
          height: fontSize + pad * 2 - 1,
          rotate: degrees(rotation),
          color: rgb(1, 1, 1),
          opacity: 0.85,
          borderColor: color,
          borderWidth: 0.5,
        });
      }
      page.drawText(t, {
        x: ox,
        y: oy,
        size: fontSize,
        font,
        color: textColor,
        rotate: degrees(rotation),
      });
    };

    if (m.type === 'count') {
      const p = toPdf(m.points[0]);
      const r = fontSize * 0.95;
      page.drawCircle({ x: p.x, y: p.y, size: r, color, opacity: 0.9, borderColor: rgb(1, 1, 1), borderWidth: 0.75 });
      drawLabel(markupLabelText(m, s, numbers[m.id]), m.points[0], rgb(1, 1, 1), false);
      continue;
    }

    const outline = markupOutline(m).map(toPdf);
    if (outline.length < 2) continue;

    if (m.type === 'area' || m.type === 'rect') {
      // drawSvgPath flips the y axis around (x, y); with the origin at (0,0)
      // a path written with negated y lands exactly on PDF user-space coords.
      const d =
        outline.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(3)} ${(-p.y).toFixed(3)}`).join(' ') + ' Z';
      page.drawSvgPath(d, {
        x: 0,
        y: 0,
        color,
        opacity: 0.18,
        borderColor: color,
        borderWidth: lineWidth,
        borderOpacity: 1,
      });
    } else {
      for (let i = 1; i < outline.length; i++) {
        page.drawLine({ start: outline[i - 1], end: outline[i], thickness: lineWidth, color });
      }
      // End ticks so the measured extent is unambiguous.
      for (const p of [outline[0], outline[outline.length - 1]]) {
        page.drawCircle({ x: p.x, y: p.y, size: lineWidth * 1.4, color });
      }
    }
    drawLabel(markupLabelText(m, s), markupLabelAnchor(m));
  }

  const bytes = await pdf.save();
  return new Blob([bytes as BlobPart], { type: 'application/pdf' });
}

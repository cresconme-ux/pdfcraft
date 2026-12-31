import { describe, it, expect } from 'vitest';
import JSZip from 'jszip';
import { PDFDocument, degrees } from 'pdf-lib';
import {
  exportMarkupsToCsv,
  buildExportTables,
  buildXlsxBytes,
  exportMarkupsToXlsx,
  sheetXml,
  columnName,
  viewToPdfPoint,
  pdfToViewPoint,
  normalizeRotation,
  hexToRgb01,
  markupLabelText,
  markupLabelAnchor,
  saveMeasurementsToPdf,
  blobToArrayBuffer,
  MARKUP_HEADERS,
} from '@/lib/pdf/measure/export';
import { scaleFromCalibration, type Markup } from '@/lib/pdf/measure/geometry';

const scale = scaleFromCalibration({ x: 0, y: 0 }, { x: 100, y: 0 }, 1, 'm');

const markups: Markup[] = [
  { id: 'a', type: 'length', page: 1, label: 'Wall "A", ext', color: '#2563eb', points: [{ x: 0, y: 0 }, { x: 300, y: 400 }] },
  { id: 'b', type: 'polylength', page: 1, label: 'Skirting', color: '#16a34a', points: [{ x: 50, y: 50 }, { x: 150, y: 50 }, { x: 150, y: 300 }] },
  { id: 'c', type: 'rect', page: 1, label: 'Slab', color: '#e11d48', points: [{ x: 100, y: 100 }, { x: 500, y: 400 }], depth: 0.5 },
  { id: 'd', type: 'area', page: 2, label: 'Slab', color: '#e11d48', points: [{ x: 0, y: 0 }, { x: 400, y: 0 }, { x: 0, y: 300 }] },
  { id: 'e', type: 'count', page: 1, label: '=Door', color: '#f59e0b', points: [{ x: 200, y: 200 }] },
  { id: 'f', type: 'count', page: 2, label: '=Door', color: '#f59e0b', points: [{ x: 220, y: 220 }] },
];

async function makePdf(pages: Array<{ size: [number, number]; rotate?: number; crop?: [number, number, number, number] }>) {
  const doc = await PDFDocument.create();
  for (const p of pages) {
    const page = doc.addPage(p.size);
    if (p.rotate) page.setRotation(degrees(p.rotate));
    if (p.crop) page.setCropBox(...p.crop);
  }
  return doc.save();
}

describe('measure CSV export', () => {
  it('writes header, rows and totals with proper escaping', () => {
    const csv = exportMarkupsToCsv(markups, scale);
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe(MARKUP_HEADERS.join(','));
    expect(lines[1]).toBe('1,1,Length,"Wall ""A"", ext",5,m,,,,,,,#2563eb');
    expect(lines[2]).toBe('2,1,Polylength,Skirting,3.5,m,,,,,,,#16a34a');
    expect(lines[3]).toBe('3,1,Rectangle,Slab,12,m²,14,m,0.5,m,6,m³,#e11d48');
    expect(lines[4]).toBe('4,2,Area,Slab,6,m²,12,m,,,,,#e11d48');
    // formula-like labels are neutralised
    expect(lines[5]).toBe("5,1,Count,'=Door,1,ea,,,,,,,#f59e0b");
    expect(lines[7]).toBe('');
    expect(lines[8]).toBe('Totals');
    expect(lines[9]).toBe('Label,Measure,Quantity,Unit');
    expect(csv).toContain('Slab,Area,18,m²');
    expect(csv).toContain('Slab,Perimeter,26,m');
    expect(csv).toContain('Slab,Volume,6,m³');
    expect(csv).toContain("'=Door,Count,2,ea");
    expect(csv.endsWith('\r\n')).toBe(true);
  });

  it('produces only headers for an empty list', () => {
    const t = buildExportTables([], scale);
    expect(t.markups).toHaveLength(1);
    expect(t.totals).toHaveLength(1);
  });
});

describe('measure XLSX export', () => {
  it('names columns like a spreadsheet', () => {
    expect(columnName(0)).toBe('A');
    expect(columnName(25)).toBe('Z');
    expect(columnName(26)).toBe('AA');
    expect(columnName(27)).toBe('AB');
  });

  it('writes numeric and escaped inline-string cells', () => {
    const xml = sheetXml([['Name', 'Qty'], ['A & <B>', 2.5], [null, 3]]);
    expect(xml).toContain('<c r="A1" s="1" t="inlineStr"><is><t xml:space="preserve">Name</t></is></c>');
    expect(xml).toContain('A &amp; &lt;B&gt;');
    expect(xml).toContain('<c r="B2"><v>2.5</v></c>');
    expect(xml).toContain('<row r="3"><c r="B3"><v>3</v></c></row>');
  });

  it('is a valid zip package with well-formed sheet XML', async () => {
    const bytes = await buildXlsxBytes(markups, scale);
    // ZIP local file header magic "PK\x03\x04"
    expect(Array.from(bytes.slice(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04]);

    const zip = await JSZip.loadAsync(bytes);
    for (const name of [
      '[Content_Types].xml',
      '_rels/.rels',
      'xl/workbook.xml',
      'xl/_rels/workbook.xml.rels',
      'xl/styles.xml',
      'xl/worksheets/sheet1.xml',
      'xl/worksheets/sheet2.xml',
    ]) {
      expect(zip.file(name), name).not.toBeNull();
    }

    const parser = new DOMParser();
    for (const name of Object.keys(zip.files).filter((n) => !zip.files[n].dir)) {
      const xml = await zip.file(name)!.async('string');
      const doc = parser.parseFromString(xml, 'application/xml');
      expect(doc.getElementsByTagName('parsererror').length, name).toBe(0);
    }

    const sheet1 = parser.parseFromString(await zip.file('xl/worksheets/sheet1.xml')!.async('string'), 'application/xml');
    const rows = sheet1.getElementsByTagName('row');
    expect(rows.length).toBe(markups.length + 1);
    const cellText = (ref: string) => {
      const c = Array.from(sheet1.getElementsByTagName('c')).find((x) => x.getAttribute('r') === ref)!;
      return c.textContent;
    };
    expect(cellText('D1')).toBe('Label');
    expect(cellText('D2')).toBe('Wall "A", ext');
    expect(cellText('E2')).toBe('5');
    expect(cellText('F4')).toBe('m²');
    expect(cellText('K4')).toBe('6');

    const wb = await zip.file('xl/workbook.xml')!.async('string');
    expect(wb).toContain('name="Markups"');
    expect(wb).toContain('name="Totals"');
    const sheet2 = await zip.file('xl/worksheets/sheet2.xml')!.async('string');
    expect(sheet2).toContain('Volume');
  });

  it('returns a Blob with the xlsx mime type', async () => {
    const blob = await exportMarkupsToXlsx(markups, scale);
    expect(blob.type).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(blob.size).toBeGreaterThan(500);
  });
});

describe('measure coordinate mapping', () => {
  const box = { x: 10, y: 20, width: 600, height: 800 };

  it('maps view points to PDF user space (bottom-left origin, crop offset)', () => {
    expect(viewToPdfPoint({ x: 0, y: 0 }, box, 0)).toEqual({ x: 10, y: 820 });
    expect(viewToPdfPoint({ x: 600, y: 800 }, box, 0)).toEqual({ x: 610, y: 20 });
    expect(viewToPdfPoint({ x: 100, y: 50 }, { x: 0, y: 0, width: 612, height: 792 }, 0)).toEqual({ x: 100, y: 742 });
  });

  it('handles rotated pages', () => {
    // 90: the view is 800 wide x 600 tall; view top-left is the PDF bottom-left corner
    expect(viewToPdfPoint({ x: 0, y: 0 }, box, 90)).toEqual({ x: 10, y: 20 });
    expect(viewToPdfPoint({ x: 800, y: 600 }, box, 90)).toEqual({ x: 610, y: 820 });
    expect(viewToPdfPoint({ x: 0, y: 0 }, box, 180)).toEqual({ x: 610, y: 20 });
    expect(viewToPdfPoint({ x: 0, y: 0 }, box, 270)).toEqual({ x: 610, y: 820 });
    expect(normalizeRotation(-90)).toBe(270);
    expect(normalizeRotation(450)).toBe(90);
  });

  it('round-trips for every rotation', () => {
    for (const rot of [0, 90, 180, 270]) {
      const p = { x: 123.5, y: 45.25 };
      const back = pdfToViewPoint(viewToPdfPoint(p, box, rot), box, rot);
      expect(back.x).toBeCloseTo(p.x, 10);
      expect(back.y).toBeCloseTo(p.y, 10);
    }
  });

  it('parses colours and builds label text', () => {
    expect(hexToRgb01('#ff0000')).toEqual({ r: 1, g: 0, b: 0 });
    expect(hexToRgb01('#0f0')).toEqual({ r: 0, g: 1, b: 0 });
    expect(markupLabelText(markups[0], scale)).toBe('Wall "A", ext: 5.00 m');
    expect(markupLabelText(markups[2], scale)).toBe('Slab: 12.00 m² / 6.00 m³');
    expect(markupLabelText(markups[4], scale, 3)).toBe('3');
    expect(markupLabelAnchor(markups[0])).toEqual({ x: 150, y: 200 });
    expect(markupLabelAnchor(markups[2])).toEqual({ x: 300, y: 250 });
  });
});

describe('saveMeasurementsToPdf', () => {
  it('produces a loadable PDF with the same pages and extra drawing content', async () => {
    const src = await makePdf([{ size: [612, 792] }, { size: [842, 595] }]);
    const blob = await saveMeasurementsToPdf(src, markups, scale);
    expect(blob.type).toBe('application/pdf');
    const out = new Uint8Array(await blobToArrayBuffer(blob));
    expect(String.fromCharCode(...out.slice(0, 5))).toBe('%PDF-');
    expect(out.length).toBeGreaterThan(src.length);

    const doc = await PDFDocument.load(out);
    expect(doc.getPageCount()).toBe(2);
    expect(doc.getPage(0).getSize()).toEqual({ width: 612, height: 792 });
    // both pages received a content stream and the label font
    for (const page of doc.getPages()) {
      expect(page.node.Contents()).toBeDefined();
      expect(page.node.Resources()?.toString()).toContain('Font');
    }
  });

  it('accepts a File, non-Latin labels, rotated and cropped pages and per-page scales', async () => {
    const src = await makePdf([
      { size: [612, 792], rotate: 90, crop: [20, 30, 500, 600] },
      { size: [612, 792], rotate: 270 },
    ]);
    const file = new File([src as BlobPart], 'plan.pdf', { type: 'application/pdf' });
    const odd: Markup[] = [
      ...markups,
      { id: 'u', type: 'length', page: 1, label: 'دیوار 壁', color: 'not-a-colour', points: [{ x: 10, y: 10 }, { x: 90, y: 10 }] },
      { id: 'x', type: 'length', page: 99, label: 'off-document', color: '#000000', points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] },
    ];
    const blob = await saveMeasurementsToPdf(file, odd, { default: scale, pages: { 2: { ...scale, unit: 'ft-in' } } });
    const doc = await PDFDocument.load(await blobToArrayBuffer(blob));
    expect(doc.getPageCount()).toBe(2);
    expect(doc.getPage(0).getRotation().angle).toBe(90);
    expect(doc.getPage(0).getCropBox()).toMatchObject({ x: 20, y: 30, width: 500, height: 600 });
  });

  it('leaves a document untouched in structure when there are no measurements', async () => {
    const src = await makePdf([{ size: [300, 300] }]);
    const blob = await saveMeasurementsToPdf(src, [], scale);
    const doc = await PDFDocument.load(await blobToArrayBuffer(blob));
    expect(doc.getPageCount()).toBe(1);
  });
});

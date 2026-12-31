import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import JSZip from 'jszip';
import { PDFDocument, degrees } from 'pdf-lib';
import { buildBlocksFromTesseract, buildPageModel, type OcrEdPage } from '@/lib/pdf/ocr-editor/model';
import {
  buildDocxBytes,
  buildDocxDocumentXml,
  buildPlainText,
  buildSearchablePdf,
  buildTablesCsv,
  countTables,
  csvEscape,
  tableToCsv,
  xmlEscape,
} from '@/lib/pdf/ocr-editor/export';

function w(text: string, x0: number, y0: number, confidence = 95) {
  return { text, confidence, bbox: { x0, y0, x1: x0 + text.length * 10, y1: y0 + 20 } };
}
function line(words: ReturnType<typeof w>[]) {
  return { words };
}

function textPage(): OcrEdPage {
  return buildPageModel(
    {
      blocks: [
        { paragraphs: [{ lines: [line([w('Hello', 50, 40), w('World', 110, 40)])] }] },
        {
          paragraphs: [
            { lines: [line([w('Fish', 50, 100), w('&', 100, 100), w('<Chips>', 120, 100)]), line([w('second', 50, 130), w('line', 120, 130)])] },
            { lines: [line([w('Next', 50, 170), w('paragraph', 100, 170)])] },
          ],
        },
      ],
    },
    { width: 600, height: 800 }
  );
}

function tablePage(): OcrEdPage {
  const page = buildPageModel(
    { blocks: [{ paragraphs: [{ lines: [line([w('Bill', 50, 20), w('of', 100, 20), w('quantities', 130, 20)])] }] }] },
    { width: 600, height: 800 }
  );
  const table = buildBlocksFromTesseract(
    {
      blocks: [
        {
          paragraphs: [
            {
              lines: [
                line([w('Item', 10, 100), w('Qty', 250, 100), w('Rate', 400, 100)]),
                line([w('Steel', 10, 130), w('bar,', 70, 130), w('12mm', 120, 130), w('12', 250, 130), w('450.00', 400, 130)]),
                line([w('Said', 10, 160), w('"ok"', 60, 160), w('7', 250, 160)]),
              ],
            },
          ],
        },
      ],
    },
    { type: 'table' }
  );
  return { ...page, blocks: [...page.blocks, ...table] };
}

async function pdfText(bytes: Uint8Array): Promise<string[]> {
  const pdfjs: any = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: bytes.slice(), useSystemFonts: false, disableFontFace: true, verbosity: 0 }).promise;
  const pages: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    pages.push(content.items.map((it: any) => it.str).join(' '));
  }
  return pages;
}

describe('ocr-editor export: text', () => {
  it('writes pages in order and skips unrecognised pages', () => {
    const text = buildPlainText([textPage(), null, tablePage()], { pageSeparator: '\n=====\n' });
    const [first, second] = text.split('\n=====\n');
    expect(first).toBe('Hello World\n\nFish & <Chips>\nsecond line\nNext paragraph');
    expect(second).toContain('Bill of quantities');
    expect(second).toContain('Item\tQty\tRate');
    expect(buildPlainText([])).toBe('');
  });
});

describe('ocr-editor export: csv', () => {
  it('escapes cells', () => {
    expect(csvEscape('plain')).toBe('plain');
    expect(csvEscape('a,b')).toBe('"a,b"');
    expect(csvEscape('say "hi"')).toBe('"say ""hi"""');
    expect(tableToCsv([['a', 'b'], ['c,d', '']])).toBe('a,b\r\n"c,d",');
  });

  it('exports table areas with columns inferred from word positions', () => {
    const csv = buildTablesCsv([textPage(), tablePage()]);
    const rows = csv.split('\r\n');
    expect(rows).toEqual([
      'Item,Qty,Rate',
      '"Steel bar, 12mm",12,450.00',
      '"Said ""ok""",7,',
    ]);
    expect(rows.every(r => r.length > 0)).toBe(true);
    expect(countTables([textPage(), tablePage()])).toBe(1);
    expect(buildTablesCsv([textPage()])).toBe('');
  });

  it('separates several tables with an empty row', () => {
    const csv = buildTablesCsv([tablePage(), tablePage()]);
    expect(csv.split('\r\n\r\n')).toHaveLength(2);
  });
});

describe('ocr-editor export: docx', () => {
  it('escapes XML and strips control characters', () => {
    expect(xmlEscape('a<b>&"c"\u0001')).toBe('a&lt;b&gt;&amp;&quot;c&quot;');
  });

  it('builds paragraphs in reading order with a page break between pages', () => {
    const xml = buildDocxDocumentXml([textPage(), tablePage()]);
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    expect(doc.getElementsByTagName('parsererror')).toHaveLength(0);

    const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
    const firstTexts = Array.from(doc.getElementsByTagNameNS(W, 't')).map(n => n.textContent);
    expect(firstTexts.slice(0, 3)).toEqual([
      'Hello World',
      'Fish & <Chips> second line',
      'Next paragraph',
    ]);
    expect(doc.getElementsByTagNameNS(W, 'br')).toHaveLength(1);
    expect(doc.getElementsByTagNameNS(W, 'tbl')).toHaveLength(1);
    expect(doc.getElementsByTagNameNS(W, 'tr')).toHaveLength(3);
    expect(doc.getElementsByTagNameNS(W, 'tc')).toHaveLength(9);
  });

  it('produces a valid zip package containing word/document.xml with the text', async () => {
    const bytes = await buildDocxBytes([textPage(), tablePage()], { title: 'Scan & review' });
    expect(bytes[0]).toBe(0x50); // PK
    expect(bytes[1]).toBe(0x4b);

    const zip = await JSZip.loadAsync(bytes);
    for (const part of ['[Content_Types].xml', '_rels/.rels', 'word/document.xml', 'word/styles.xml', 'word/_rels/document.xml.rels', 'docProps/core.xml']) {
      expect(zip.file(part), part).not.toBeNull();
    }
    const xml = await zip.file('word/document.xml')!.async('string');
    expect(xml).toContain('Hello World');
    expect(xml).toContain('Fish &amp; &lt;Chips&gt; second line');
    expect(xml).toContain('Steel bar, 12mm');
    const types = await zip.file('[Content_Types].xml')!.async('string');
    expect(types).toContain('wordprocessingml.document.main+xml');
    const core = await zip.file('docProps/core.xml')!.async('string');
    expect(core).toContain('Scan &amp; review');
    for (const part of Object.keys(zip.files)) {
      if (!part.endsWith('.xml') && !part.endsWith('.rels')) continue;
      const parsed = new DOMParser().parseFromString(await zip.file(part)!.async('string'), 'application/xml');
      expect(parsed.getElementsByTagName('parsererror'), part).toHaveLength(0);
    }
  });

  it('still produces a document when nothing was recognised', async () => {
    const zip = await JSZip.loadAsync(await buildDocxBytes([null]));
    expect(await zip.file('word/document.xml')!.async('string')).toContain('<w:p/>');
  });
});

describe('ocr-editor export: searchable PDF', () => {
  // 1x1 white PNG
  const PNG = Uint8Array.from(
    atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='),
    c => c.charCodeAt(0)
  );
  const getImage = async () => ({ bytes: PNG, format: 'png' as const });

  it('builds one page per input from page images, sized in points', async () => {
    const bytes = await buildSearchablePdf(
      [
        { model: textPage(), widthPt: 300, heightPt: 400, getImage },
        { model: null, widthPt: 400, heightPt: 300, getImage },
        { model: tablePage(), widthPt: 300, heightPt: 400 },
      ],
      { title: 'scan.pdf (OCR)', languages: ['eng'] }
    );
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(3);
    expect(doc.getPage(0).getSize()).toEqual({ width: 300, height: 400 });
    expect(doc.getPage(1).getSize()).toEqual({ width: 400, height: 300 });
    expect(doc.getTitle()).toBe('scan.pdf (OCR)');
  });

  it('writes the corrected words into the text layer', async () => {
    const bytes = await buildSearchablePdf([
      { model: textPage(), widthPt: 300, heightPt: 400, getImage },
      { model: null, widthPt: 300, heightPt: 400, getImage },
    ]);
    const [first, second] = await pdfText(bytes);
    for (const word of ['Hello', 'World', 'Fish', '<Chips>', 'paragraph']) {
      expect(first).toContain(word);
    }
    expect(second.trim()).toBe('');
  });

  it('reuses original pages of the source PDF and reports progress', async () => {
    const src = await PDFDocument.create();
    src.addPage([612, 792]);
    src.addPage([500, 700]);
    const rotated = src.addPage([612, 792]);
    rotated.setRotation(degrees(90));
    const sourcePdf = await src.save();

    const progress: number[] = [];
    const bytes = await buildSearchablePdf(
      [
        { model: textPage(), widthPt: 612, heightPt: 792, sourcePageIndex: 0, getImage },
        { model: null, widthPt: 500, heightPt: 700, sourcePageIndex: 1, getImage },
        // Rotated source page: rebuilt from its (upright) image
        { model: textPage(), widthPt: 792, heightPt: 612, sourcePageIndex: 2, getImage },
        // Out-of-range source page falls back to the image
        { model: null, widthPt: 200, heightPt: 100, sourcePageIndex: 9, getImage },
      ],
      { sourcePdf, onProgress: done => progress.push(done) }
    );
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(4);
    expect(doc.getPage(0).getSize()).toEqual({ width: 612, height: 792 });
    expect(doc.getPage(1).getSize()).toEqual({ width: 500, height: 700 });
    expect(doc.getPage(2).getSize()).toEqual({ width: 792, height: 612 });
    expect(doc.getPage(2).getRotation().angle).toBe(0);
    expect(doc.getPage(3).getSize()).toEqual({ width: 200, height: 100 });
    expect(progress).toEqual([1, 2, 3, 4]);
    expect((await pdfText(bytes))[0]).toContain('Hello');
  });

  it('falls back to page images when the source PDF cannot be read', async () => {
    const bytes = await buildSearchablePdf(
      [{ model: textPage(), widthPt: 300, heightPt: 400, sourcePageIndex: 0, getImage }],
      { sourcePdf: new Uint8Array([1, 2, 3]) }
    );
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(1);
  });

  it('skips non-Latin words when no Unicode font is available, without failing', async () => {
    const page = buildPageModel(
      { blocks: [{ paragraphs: [{ lines: [line([w('Hello', 10, 10), w('日本語', 80, 10), w('café', 150, 10)])] }] }] },
      { width: 300, height: 100 }
    );
    const bytes = await buildSearchablePdf([{ model: page, widthPt: 300, heightPt: 100 }], {
      loadFont: async () => null,
    });
    const [text] = await pdfText(bytes);
    expect(text).toContain('Hello');
    expect(text).toContain('café');
  });

  it('embeds a Unicode font for Arabic text', async () => {
    const fontPath = path.resolve(process.cwd(), 'public/fonts/NotoNaskhArabic-Regular.ttf');
    if (!fs.existsSync(fontPath)) return;
    const page = buildPageModel(
      { blocks: [{ paragraphs: [{ lines: [line([w('Hello', 10, 10), w('سلام', 80, 10)])] }] }] },
      { width: 300, height: 100 }
    );
    const asked: string[] = [];
    const bytes = await buildSearchablePdf([{ model: page, widthPt: 300, heightPt: 100 }], {
      loadFont: async kind => {
        asked.push(kind);
        return kind === 'arabic' ? new Uint8Array(fs.readFileSync(fontPath)) : null;
      },
    });
    expect(asked).toEqual(['arabic']);
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(1);
    const [text] = await pdfText(bytes);
    expect(text).toContain('Hello');
    expect(text.replace(/\s/g, '')).toContain('سلام');
  });
});

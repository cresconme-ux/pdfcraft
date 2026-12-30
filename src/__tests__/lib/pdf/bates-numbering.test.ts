import { describe, it, expect } from 'vitest';
import {
  PDFDocument,
  PDFArray,
  PDFName,
  PDFRawStream,
  PDFStream,
  decodePDFRawStream,
  degrees,
} from 'pdf-lib';
import JSZip from 'jszip';
import {
  applyBatesNumbering,
  buildBatesCsv,
  buildBatesOutputName,
  clampDigits,
  dedupeFileNames,
  formatBatesNumber,
  layoutBatesStamp,
  parseBatesPageRange,
  planBatesSequence,
} from '@/lib/pdf/processors/bates-numbering';

function toFile(bytes: Uint8Array, name: string): File {
  const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const file = new File([arrayBuffer], name, { type: 'application/pdf' });
  Object.defineProperty(file, 'arrayBuffer', { value: async () => arrayBuffer, writable: false });
  return file;
}

async function makePdf(name: string, pageCount: number, edit?: (doc: PDFDocument) => void): Promise<File> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i++) doc.addPage([612, 792]);
  edit?.(doc);
  return toFile(await doc.save(), name);
}

async function blobBytes(blob: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

const hex = (text: string) =>
  Array.from(text).map(ch => ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')).join('');

/** Decoded content streams of every page, one string per page. */
async function pageContents(bytes: Uint8Array): Promise<string[]> {
  const doc = await PDFDocument.load(bytes);
  return doc.getPages().map(page => {
    const contents = page.node.Contents();
    const streams: PDFStream[] = [];
    if (contents instanceof PDFArray) {
      for (let i = 0; i < contents.size(); i++) {
        const s = contents.lookup(i);
        if (s instanceof PDFStream) streams.push(s);
      }
    } else if (contents instanceof PDFStream) {
      streams.push(contents);
    }
    return streams
      .map(s => (s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : s.getContents()))
      .map(b => Array.from(b).map(c => String.fromCharCode(c)).join(''))
      .join('\n');
  });
}

/** Text matrices (a b c d e f) of every `Tm` in a content stream. */
function textMatrices(content: string): number[][] {
  return [...content.matchAll(/((?:-?[\d.]+(?:e-?\d+)?\s+){6})Tm/g)].map(m => m[1].trim().split(/\s+/).map(Number));
}

describe('formatBatesNumber', () => {
  it('pads to the requested digits and adds prefix and suffix', () => {
    expect(formatBatesNumber(1, { prefix: 'ABC', suffix: '', digits: 6 })).toBe('ABC000001');
    expect(formatBatesNumber(24, { prefix: 'ABC-', suffix: '-X', digits: 4 })).toBe('ABC-0024-X');
    expect(formatBatesNumber(7, { prefix: '', suffix: '', digits: 15 })).toBe('000000000000007');
  });

  it('never truncates a number that is longer than the digit count', () => {
    expect(formatBatesNumber(12345, { prefix: '', suffix: '', digits: 3 })).toBe('12345');
  });

  it('keeps digits within 3-15', () => {
    expect(clampDigits(1)).toBe(3);
    expect(clampDigits(99)).toBe(15);
    expect(clampDigits(NaN)).toBe(6);
    expect(formatBatesNumber(1, { prefix: '', suffix: '', digits: 1 })).toBe('001');
  });
});

describe('parseBatesPageRange', () => {
  it('treats empty and "all" as every page', () => {
    expect(parseBatesPageRange('', 3)).toEqual([0, 1, 2]);
    expect(parseBatesPageRange(' All ', 3)).toEqual([0, 1, 2]);
    expect(parseBatesPageRange(undefined, 2)).toEqual([0, 1]);
  });

  it('reads lists, ranges and open ranges', () => {
    expect(parseBatesPageRange('1-3, 5', 6)).toEqual([0, 1, 2, 4]);
    expect(parseBatesPageRange('4-', 6)).toEqual([3, 4, 5]);
    expect(parseBatesPageRange('-2', 6)).toEqual([0, 1]);
    expect(parseBatesPageRange('3,1,3', 6)).toEqual([0, 2]);
  });

  it('rejects ranges it cannot honour', () => {
    expect(() => parseBatesPageRange('abc', 5)).toThrow();
    expect(() => parseBatesPageRange('2-9', 5)).toThrow();
    expect(() => parseBatesPageRange('0', 5)).toThrow();
    expect(() => parseBatesPageRange('4-2', 5)).toThrow();
  });
});

describe('planBatesSequence', () => {
  it('runs one sequence across all files when continuous', () => {
    const plans = planBatesSequence([3, 2, 4], { startNumber: 1, increment: 1, continuous: true });
    expect(plans.map(p => [p.firstNumber, p.lastNumber])).toEqual([[1, 3], [4, 5], [6, 9]]);
  });

  it('restarts for each file when not continuous', () => {
    const plans = planBatesSequence([3, 2], { startNumber: 100, increment: 1, continuous: false });
    expect(plans.map(p => p.numbers)).toEqual([[100, 101, 102], [100, 101]]);
  });

  it('honours the increment and files with no stamped pages', () => {
    const plans = planBatesSequence([2, 0, 2], { startNumber: 10, increment: 5, continuous: true });
    expect(plans[0].numbers).toEqual([10, 15]);
    expect(plans[1]).toEqual({ numbers: [], firstNumber: null, lastNumber: null });
    expect(plans[2].numbers).toEqual([20, 25]);
  });
});

describe('file names and CSV', () => {
  it('names output after the Bates range when asked', () => {
    expect(buildBatesOutputName('a.pdf', 'ABC000001', 'ABC000024', true)).toBe('ABC000001-ABC000024.pdf');
    expect(buildBatesOutputName('a.pdf', 'ABC000001', 'ABC000001', true)).toBe('ABC000001.pdf');
    expect(buildBatesOutputName('Report.PDF', 'X001', 'X002', false)).toBe('Report_bates.pdf');
    expect(buildBatesOutputName('a.pdf', 'A/B:001', 'A/B:002', true)).toBe('A_B_001-A_B_002.pdf');
    // nothing stamped -> keep the source name
    expect(buildBatesOutputName('a.pdf', '', '', true)).toBe('a_bates.pdf');
  });

  it('makes duplicate names unique', () => {
    expect(dedupeFileNames(['a.pdf', 'A.pdf', 'b.pdf', 'a.pdf'])).toEqual(['a.pdf', 'A (2).pdf', 'b.pdf', 'a (3).pdf']);
  });

  it('builds a CSV index with quoting', () => {
    const csv = buildBatesCsv([
      { sourceName: 'one, two.pdf', outputName: 'o.pdf', firstBates: 'A001', lastBates: 'A003', pageCount: 3, stampedPages: 3 },
      { sourceName: '=cmd.pdf', outputName: 'p.pdf', firstBates: '', lastBates: '', pageCount: 1, stampedPages: 0 },
    ]);
    const lines = csv.trim().split('\r\n');
    expect(lines[0]).toBe('File name,Output file,First Bates,Last Bates,Page count,Stamped pages');
    expect(lines[1]).toBe('"one, two.pdf",o.pdf,A001,A003,3,3');
    expect(lines[2].startsWith("'=cmd.pdf")).toBe(true);
  });
});

describe('layoutBatesStamp', () => {
  const opts = { marginX: 36, marginY: 28, fontSize: 10 };
  const line = [{ text: 'X', width: 50 }];

  it('places the stamp inside the visible box on an upright page', () => {
    const box = { x: 0, y: 0, width: 612, height: 792 };
    const [br] = layoutBatesStamp(box, 0, line, { ...opts, position: 'bottom-right' });
    expect(br).toMatchObject({ x: 612 - 36 - 50, y: 28, angle: 0 });
    const [tl] = layoutBatesStamp(box, 0, line, { ...opts, position: 'top-left' });
    expect(tl.x).toBe(36);
    expect(tl.y).toBeCloseTo(792 - 28 - 7.5);
    const [bc] = layoutBatesStamp(box, 0, line, { ...opts, position: 'bottom-center' });
    expect(bc.x).toBe((612 - 50) / 2);
  });

  it('offsets by the crop box origin', () => {
    const [bl] = layoutBatesStamp({ x: 100, y: 200, width: 300, height: 400 }, 0, line, { ...opts, position: 'bottom-left' });
    expect(bl).toMatchObject({ x: 136, y: 228 });
  });

  it('maps displayed corners to page space for rotated pages', () => {
    const box = { x: 0, y: 0, width: 612, height: 792 };
    // Rotate 90 (clockwise): the displayed bottom-left corner is the page's bottom-right
    const [bl90] = layoutBatesStamp(box, 90, line, { ...opts, position: 'bottom-left' });
    expect(bl90).toMatchObject({ x: 612 - 28, y: 36, angle: 90 });
    // Rotate 180: displayed bottom-left is the page's top-right
    const [bl180] = layoutBatesStamp(box, 180, line, { ...opts, position: 'bottom-left' });
    expect(bl180).toMatchObject({ x: 612 - 36, y: 792 - 28, angle: 180 });
    // Rotate 270: displayed bottom-left is the page's top-left
    const [bl270] = layoutBatesStamp(box, 270, line, { ...opts, position: 'bottom-left' });
    expect(bl270).toMatchObject({ x: 28, y: 792 - 36, angle: 270 });
  });

  it('stacks the second line under the number', () => {
    const box = { x: 0, y: 0, width: 612, height: 792 };
    const two = [{ text: 'A', width: 10 }, { text: 'B', width: 10 }];
    const top = layoutBatesStamp(box, 0, two, { ...opts, position: 'top-left' });
    expect(top[0].y).toBeGreaterThan(top[1].y);
    const bottom = layoutBatesStamp(box, 0, two, { ...opts, position: 'bottom-left' });
    expect(bottom[0].y).toBeGreaterThan(bottom[1].y);
    expect(bottom[1].y).toBe(28);
  });
});

describe('applyBatesNumbering', () => {
  it('numbers a single PDF, keeps the page count and writes the text', async () => {
    const file = await makePdf('contract.pdf', 3);
    const out = await applyBatesNumbering([file], { prefix: 'ABC', digits: 6, secondLine: 'CONFIDENTIAL' });
    expect(out.success).toBe(true);
    expect(out.filename).toBe('contract_bates.pdf');

    const bytes = await blobBytes(out.result as Blob);
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(3);

    const contents = await pageContents(bytes);
    expect(contents[0]).toContain(`<${hex('ABC000001')}> Tj`);
    expect(contents[1]).toContain(`<${hex('ABC000002')}> Tj`);
    expect(contents[2]).toContain(`<${hex('ABC000003')}> Tj`);
    expect(contents[0]).not.toContain(hex('ABC000002'));
    expect(contents[2]).toContain(`<${hex('CONFIDENTIAL')}> Tj`);

    const meta = out.metadata as { entries: { firstBates: string; lastBates: string; pageCount: number }[]; csv: string };
    expect(meta.entries[0]).toMatchObject({ firstBates: 'ABC000001', lastBates: 'ABC000003', pageCount: 3 });
    expect(meta.csv).toContain('contract.pdf,contract_bates.pdf,ABC000001,ABC000003,3,3');
  });

  it('returns a ZIP with a CSV log and a continuous sequence for several files', async () => {
    const a = await makePdf('a.pdf', 2);
    const b = await makePdf('b.pdf', 3);
    const out = await applyBatesNumbering([a, b], { prefix: 'D', digits: 4, renameToRange: true });
    expect(out.success).toBe(true);
    expect(out.filename).toBe('Bates_D0001-D0005.zip');

    const zip = await JSZip.loadAsync(await blobBytes(out.result as Blob));
    expect(Object.keys(zip.files).sort()).toEqual(['D0001-D0002.pdf', 'D0003-D0005.pdf', 'bates-index.csv']);

    const second = await zip.file('D0003-D0005.pdf')!.async('uint8array');
    expect((await PDFDocument.load(second)).getPageCount()).toBe(3);
    const contents = await pageContents(second);
    expect(contents[0]).toContain(`<${hex('D0003')}> Tj`);
    expect(contents[2]).toContain(`<${hex('D0005')}> Tj`);

    const csv = await zip.file('bates-index.csv')!.async('string');
    expect(csv).toContain('a.pdf,D0001-D0002.pdf,D0001,D0002,2,2');
    expect(csv).toContain('b.pdf,D0003-D0005.pdf,D0003,D0005,3,3');
  });

  it('restarts the sequence per file when continuous is off', async () => {
    const a = await makePdf('a.pdf', 2);
    const b = await makePdf('b.pdf', 2);
    const out = await applyBatesNumbering([a, b], { prefix: 'P', digits: 3, continuous: false, startNumber: 5 });
    expect(out.success).toBe(true);
    const entries = (out.metadata as { entries: { firstBates: string; lastBates: string }[] }).entries;
    expect(entries.map(e => [e.firstBates, e.lastBates])).toEqual([['P005', 'P006'], ['P005', 'P006']]);

    const zip = await JSZip.loadAsync(await blobBytes(out.result as Blob));
    const contents = await pageContents(await zip.file('b_bates.pdf')!.async('uint8array'));
    expect(contents[0]).toContain(`<${hex('P005')}> Tj`);
  });

  it('stamps only the pages in the range and numbers them consecutively', async () => {
    const file = await makePdf('r.pdf', 4);
    const out = await applyBatesNumbering([file], { prefix: 'R', digits: 3, pageRanges: ['2-3'] });
    expect(out.success).toBe(true);
    const contents = await pageContents(await blobBytes(out.result as Blob));
    expect(contents).toHaveLength(4);
    expect(contents[0]).not.toContain('Tj');
    expect(contents[1]).toContain(`<${hex('R001')}> Tj`);
    expect(contents[2]).toContain(`<${hex('R002')}> Tj`);
    expect(contents[3]).not.toContain('Tj');
  });

  it('uses the increment', async () => {
    const file = await makePdf('i.pdf', 2);
    const out = await applyBatesNumbering([file], { digits: 3, startNumber: 10, increment: 10 });
    const contents = await pageContents(await blobBytes(out.result as Blob));
    expect(contents[1]).toContain(`<${hex('020')}> Tj`);
  });

  it('places the stamp at the displayed corner of a rotated, cropped page', async () => {
    const file = await makePdf('rot.pdf', 1, doc => {
      const page = doc.getPage(0);
      page.setCropBox(50, 60, 400, 500);
      page.setRotation(degrees(90));
    });
    const out = await applyBatesNumbering([file], {
      digits: 3, position: 'bottom-left', marginX: 20, marginY: 10, fontSize: 10,
    });
    expect(out.success).toBe(true);
    const [content] = await pageContents(await blobBytes(out.result as Blob));
    const [m] = textMatrices(content);
    // 90 degree counter-clockwise text: a=cos 90=0, b=sin 90=1
    expect(m[0]).toBeCloseTo(0);
    expect(m[1]).toBeCloseTo(1);
    // displayed bottom-left = right edge of the crop box, near its bottom
    expect(m[4]).toBeCloseTo(50 + 400 - 10);
    expect(m[5]).toBeCloseTo(60 + 20);
  });

  it('reports bad input instead of producing a file', async () => {
    const file = await makePdf('x.pdf', 2);
    expect((await applyBatesNumbering([], {})).success).toBe(false);
    expect((await applyBatesNumbering([file], { pageRanges: ['5-9'] })).success).toBe(false);
    expect((await applyBatesNumbering([file], { increment: 0 })).success).toBe(false);
    const nonLatin = await applyBatesNumbering([file], { prefix: '\u0645\u062B\u0627\u0644' });
    expect(nonLatin.success).toBe(false);
    const notPdf = toFile(new Uint8Array([1, 2, 3, 4]), 'bad.pdf');
    expect((await applyBatesNumbering([notPdf], {})).success).toBe(false);
  });

  it('marks the stamp streams', async () => {
    const file = await makePdf('m.pdf', 1);
    const out = await applyBatesNumbering([file], {});
    const doc = await PDFDocument.load(await blobBytes(out.result as Blob));
    const contents = doc.getPage(0).node.Contents() as PDFArray;
    const last = contents.lookup(contents.size() - 1) as PDFStream;
    expect(last.dict.has(PDFName.of('PDFCraftBates'))).toBe(true);
  });
});

import { describe, it, expect } from 'vitest';
import {
  PDFDocument,
  PDFName,
  PDFString,
  PDFBool,
  StandardFonts,
  degrees,
} from 'pdf-lib';
import {
  applyQuickFixes,
  describePageSize,
  effectiveDpi,
  formatPageList,
  isStandard14Font,
  isSubsetFontName,
  isValidLanguageTag,
  multiplyMatrix,
  readHeaderVersion,
  reportToHtml,
  reportToJson,
  runPreflight,
  titleFromFileName,
  tokenizeContentStream,
  type ContentOp,
  type PreflightCheckId,
  type PreflightReport,
} from '@/lib/pdf/processors/preflight-check';

function toFile(bytes: Uint8Array, name: string): File {
  const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const file = new File([arrayBuffer], name, { type: 'application/pdf' });
  Object.defineProperty(file, 'arrayBuffer', { value: async () => arrayBuffer, writable: false });
  return file;
}

async function blobBytes(blob: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

async function build(name: string, edit: (doc: PDFDocument) => Promise<void> | void): Promise<File> {
  const doc = await PDFDocument.create();
  await edit(doc);
  return toFile(await doc.save(), name);
}

const item = (report: PreflightReport, id: PreflightCheckId) => {
  const found = report.items.find(i => i.id === id);
  if (!found) throw new Error(`no item ${id}`);
  return found;
};

// 2x2 red PNG
const PNG_2X2 = Uint8Array.from(atob(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAAMQMEAoAHfID/Wjc8iAAAAAASUVORK5CYII='
), c => c.charCodeAt(0));

describe('helpers', () => {
  it('reads the header version', () => {
    expect(readHeaderVersion(new TextEncoder().encode('%PDF-1.7\n%âãÏÓ'))).toBe('1.7');
    expect(readHeaderVersion(new TextEncoder().encode('hello'))).toBeNull();
  });

  it('recognises subset and standard font names', () => {
    expect(isSubsetFontName('ABCDEF+Calibri')).toBe(true);
    expect(isSubsetFontName('Calibri')).toBe(false);
    expect(isStandard14Font('Helvetica-Bold')).toBe(true);
    expect(isStandard14Font('ABCDEF+Helvetica')).toBe(true);
    expect(isStandard14Font('Arial')).toBe(false);
  });

  it('names page sizes', () => {
    expect(describePageSize(595.28, 841.89)).toBe('A4 portrait (210 x 297 mm)');
    expect(describePageSize(841.89, 595.28)).toBe('A4 landscape (297 x 210 mm)');
    expect(describePageSize(612, 792)).toContain('Letter portrait');
    expect(describePageSize(500, 500)).toContain('square');
  });

  it('computes effective resolution from the placement matrix', () => {
    // 600 px across 2 inches = 300 dpi
    expect(effectiveDpi(600, 300, [144, 0, 0, 72, 0, 0]).dpi).toBeCloseTo(300);
    // rotated placement: same size, 90 degrees
    expect(effectiveDpi(600, 300, [0, 144, -72, 0, 0, 0]).dpi).toBeCloseTo(300);
    // the lower of the two directions counts
    expect(effectiveDpi(600, 300, [144, 0, 0, 144, 0, 0]).dpi).toBeCloseTo(150);
    expect(effectiveDpi(600, 300, [0, 0, 0, 0, 0, 0]).dpi).toBeNull();
  });

  it('multiplies matrices in cm order', () => {
    // scale by 2, then translate by (10, 20)
    expect(multiplyMatrix([2, 0, 0, 2, 0, 0], [1, 0, 0, 1, 10, 20])).toEqual([2, 0, 0, 2, 10, 20]);
    // translate by (5,5) inside a x2 scale -> moves 10
    expect(multiplyMatrix([1, 0, 0, 1, 5, 5], [2, 0, 0, 2, 0, 0])).toEqual([2, 0, 0, 2, 10, 10]);
  });

  it('formats page lists and titles', () => {
    expect(formatPageList([1, 2, 3, 7, 9, 10])).toBe('1-3, 7, 9-10');
    expect(formatPageList([1, 2], 10)).toBe('1-2 and 8 more');
    expect(formatPageList([])).toBe('');
    expect(titleFromFileName('Site_Report__final.pdf')).toBe('Site Report final');
    expect(isValidLanguageTag('en-GB')).toBe(true);
    expect(isValidLanguageTag('ur')).toBe(true);
    expect(isValidLanguageTag('english language')).toBe(false);
  });
});

describe('tokenizeContentStream', () => {
  const run = (src: string) => {
    const ops: ContentOp[] = [];
    tokenizeContentStream(Uint8Array.from(src, c => c.charCodeAt(0)), op => ops.push(op));
    return ops;
  };

  it('reads operators with numeric and name operands', () => {
    const ops = run('q 2 0 0 2 10 -5.5 cm /Im1 Do Q');
    expect(ops.map(o => o.op)).toEqual(['q', 'cm', 'Do', 'Q']);
    expect(ops[1].args).toEqual([2, 0, 0, 2, 10, -5.5]);
    expect(ops[2].args).toEqual(['/Im1']);
  });

  it('skips strings, comments and arrays without confusing operators', () => {
    const ops = run('BT /F1 12 Tf (Do q \\) cm) Tj [(A) -20 <4142>] TJ % Do this\n() Tj ET');
    expect(ops.map(o => o.op)).toEqual(['BT', 'Tf', 'Tj', 'TJ', 'Tj', 'ET']);
    expect(ops[2].stringBytes).toBeGreaterThan(0);
    expect(ops[3].stringBytes).toBe(3);
    expect(ops[4].stringBytes).toBe(0);
  });

  it('steps over inline image data', () => {
    const ops = run('q 10 0 0 10 0 0 cm BI /W 4 /H 2 /CS /RGB /BPC 8 ID \x00Do q Q\xff EI Q 1 0 0 rg');
    expect(ops.map(o => o.op)).toEqual(['q', 'cm', 'BI', 'Q', 'rg']);
    expect(ops[2].inlineImage).toMatchObject({ W: 4, H: 2, CS: '/RGB', BPC: 8 });
  });
});

describe('runPreflight', () => {
  it('flags a standard font that is not embedded', async () => {
    const file = await build('plain.pdf', async doc => {
      const font = await doc.embedFont(StandardFonts.Helvetica);
      doc.addPage([595, 842]).drawText('Hello preflight', { x: 50, y: 700, size: 14, font });
    });
    const report = await runPreflight(file, { profile: 'print' });
    expect(report.fonts).toHaveLength(1);
    expect(report.fonts[0]).toMatchObject({ name: 'Helvetica', embedded: false, standard14: true, subset: false, pages: [1] });
    const fonts = item(report, 'fonts-embedded');
    expect(fonts.severity).toBe('fail');
    expect(fonts.pages).toEqual([1]);
    expect(fonts.fix).toContain('Font to Outline');
    expect(fonts.fixTool).toBe('font-to-outline');
    // the same finding is only a warning for screen use
    const screen = await runPreflight(file, { profile: 'screen' });
    expect(item(screen, 'fonts-embedded').severity).toBe('warn');
    expect(report.verdict).toBe('fail');
  });

  it('reports version, encryption state and extractable text', async () => {
    const file = await build('text.pdf', async doc => {
      const font = await doc.embedFont(StandardFonts.TimesRoman);
      doc.addPage([595, 842]).drawText('Some text', { x: 50, y: 700, size: 12, font });
    });
    const report = await runPreflight(file);
    expect(report.facts.pdfVersion).toMatch(/^1\.\d$/);
    expect(item(report, 'encryption').severity).toBe('pass');
    expect(item(report, 'text-extractable').severity).toBe('pass');
    expect(report.facts.textPages).toBe(1);
    expect(report.facts.colorSpaces).toContain('DeviceRGB');
  });

  it('flags an untagged document and missing language, title and DisplayDocTitle', async () => {
    const file = await build('untagged.pdf', doc => { doc.addPage([595, 842]); });
    const report = await runPreflight(file, { profile: 'accessibility' });
    expect(report.facts.tagged).toBe(false);
    expect(item(report, 'tagged').severity).toBe('fail');
    expect(item(report, 'language').severity).toBe('fail');
    expect(item(report, 'title').severity).toBe('fail');
    expect(item(report, 'display-doc-title').severity).toBe('warn');
    expect(report.quickFixes).toEqual({ title: true, language: true, displayDocTitle: true });
    // in the print profile the same facts are informational
    const print = await runPreflight(file, { profile: 'print' });
    expect(item(print, 'tagged').severity).toBe('info');
  });

  it('recognises a tagged document with language and figure alt text', async () => {
    const file = await build('tagged.pdf', doc => {
      const page = doc.addPage([595, 842]);
      const ctx = doc.context;
      const rootRef = ctx.nextRef();
      const withAlt = ctx.register(ctx.obj({ Type: 'StructElem', S: 'Figure', P: rootRef, Pg: page.ref, Alt: PDFString.of('Site plan'), K: 0 }));
      // custom role mapped to Figure, no alt text
      const noAlt = ctx.register(ctx.obj({ Type: 'StructElem', S: 'Photo', P: rootRef, Pg: page.ref, K: 1 }));
      const para = ctx.register(ctx.obj({ Type: 'StructElem', S: 'P', P: rootRef, Pg: page.ref, K: 2 }));
      ctx.assign(rootRef, ctx.obj({ Type: 'StructTreeRoot', K: [withAlt, noAlt, para], RoleMap: { Photo: 'Figure' } }));
      doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
      doc.catalog.set(PDFName.of('MarkInfo'), ctx.obj({ Marked: PDFBool.True }));
      doc.setLanguage('en-GB');
      doc.setTitle('Tagged sample', { showInWindowTitleBar: true });
    });
    const report = await runPreflight(file, { profile: 'accessibility' });
    expect(report.facts.tagged).toBe(true);
    expect(item(report, 'tagged').severity).toBe('pass');
    expect(item(report, 'language').severity).toBe('pass');
    expect(item(report, 'title').severity).toBe('pass');
    expect(item(report, 'display-doc-title').severity).toBe('pass');
    const alt = item(report, 'alt-text');
    expect(alt.severity).toBe('fail');
    expect(alt.title).toContain('1 of 2');
    expect(alt.pages).toEqual([1]);
    expect(report.quickFixes).toEqual({ title: false, language: false, displayDocTitle: false });
  });

  it('flags mixed page sizes and orientations', async () => {
    const file = await build('mixed.pdf', doc => {
      doc.addPage([595, 842]);
      doc.addPage([595, 842]);
      doc.addPage([842, 1191]);
      doc.addPage([842, 595]);
    });
    const report = await runPreflight(file, { profile: 'print' });
    const sizes = item(report, 'page-sizes');
    expect(sizes.severity).toBe('warn');
    expect(sizes.pages).toEqual([3]);
    expect(item(report, 'page-orientation').severity).toBe('warn');
    expect(report.pageSizes.length).toBe(3);
  });

  it('treats a rotated page as its displayed size', async () => {
    const file = await build('rot.pdf', doc => {
      doc.addPage([595, 842]);
      doc.addPage([842, 595]).setRotation(degrees(90)); // displays as portrait A4
    });
    const report = await runPreflight(file);
    expect(item(report, 'page-sizes').severity).toBe('pass');
    expect(item(report, 'page-orientation').severity).toBe('pass');
  });

  it('measures image resolution and flags a scan-like page', async () => {
    const file = await build('scan.pdf', async doc => {
      const image = await doc.embedPng(PNG_2X2);
      // a 40x40 px image would be needed to pass the size filter, so check the raw list too
      doc.addPage([595, 842]).drawImage(image, { x: 0, y: 0, width: 144, height: 144 });
    });
    const report = await runPreflight(file, { profile: 'accessibility' });
    expect(report.images).toHaveLength(1);
    expect(report.images[0]).toMatchObject({ page: 1, widthPx: 2, heightPx: 2, dpi: 1, placedWidthPt: 144, placedHeightPt: 144 });
    expect(report.images[0].colorSpace).toBe('DeviceRGB');
    const text = item(report, 'text-extractable');
    expect(text.severity).toBe('fail');
    expect(text.fix).toContain('OCR PDF');
    expect(text.pages).toEqual([1]);
    expect(report.facts.imageOnlyPages).toEqual([1]);
    // tiny images are not judged, and that is said rather than passed
    expect(item(report, 'image-resolution').severity).toBe('unknown');
  });

  it('flags a low-resolution image against the threshold', async () => {
    const make = (placedPt: number) => build('img.pdf', doc => {
      const ctx = doc.context;
      const data = new Uint8Array(100 * 100 * 3).fill(200);
      const imageRef = ctx.register(ctx.stream(data, {
        Type: 'XObject', Subtype: 'Image', Width: 100, Height: 100, ColorSpace: 'DeviceCMYK', BitsPerComponent: 8,
      }));
      const page = doc.addPage([595, 842]);
      page.node.set(PDFName.of('Resources'), ctx.obj({ XObject: { Im0: imageRef } }));
      // the image sits inside a form-like nested scale: 0.5 x (2 * placedPt)
      const content = ctx.register(ctx.stream(`q 0.5 0 0 0.5 0 0 cm q ${placedPt * 2} 0 0 ${placedPt * 2} 20 20 cm /Im0 Do Q Q`));
      page.node.set(PDFName.of('Contents'), content);
    });
    // 100 px over 72 pt (1 inch) = 100 dpi
    const low = await runPreflight(await make(72), { profile: 'print' });
    expect(low.images[0].dpi).toBe(100);
    expect(low.images[0].colorSpace).toBe('DeviceCMYK');
    expect(low.minImageDpi).toBe(300);
    expect(item(low, 'image-resolution').severity).toBe('fail');
    expect(item(low, 'image-resolution').pages).toEqual([1]);
    // 100 px over 18 pt (0.25 inch) = 400 dpi
    const high = await runPreflight(await make(18), { profile: 'print' });
    expect(high.images[0].dpi).toBe(400);
    expect(item(high, 'image-resolution').severity).toBe('pass');
    // user threshold
    const custom = await runPreflight(await make(72), { profile: 'print', minImageDpi: 96 });
    expect(item(custom, 'image-resolution').severity).toBe('pass');
  });

  it('finds JavaScript, embedded files, annotations and transparency', async () => {
    const file = await build('active.pdf', async doc => {
      doc.addJavaScript('hello', 'app.alert("hi");');
      await doc.attach(new Uint8Array([1, 2, 3]), 'data.bin', { mimeType: 'application/octet-stream' });
      const page = doc.addPage([595, 842]);
      page.drawRectangle({ x: 10, y: 10, width: 50, height: 50, opacity: 0.5 });
      const ctx = doc.context;
      const link = ctx.register(ctx.obj({
        Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 10, 10],
        A: { Type: 'Action', S: 'Launch', F: PDFString.of('calc.exe') },
      }));
      page.node.set(PDFName.of('Annots'), ctx.obj([link]));
      doc.getForm().createTextField('name').addToPage(page, { x: 100, y: 100, width: 100, height: 20 });
    });
    const report = await runPreflight(file, { profile: 'archive' });
    expect(report.facts.javascriptCount).toBe(1);
    expect(item(report, 'javascript').severity).toBe('fail');
    expect(item(report, 'javascript').fix).toContain('Sanitize PDF');
    expect(report.facts.launchActionCount).toBe(1);
    expect(item(report, 'launch-actions').severity).toBe('fail');
    expect(report.facts.embeddedFileCount).toBe(1);
    expect(report.facts.annotationCount).toBe(1);
    expect(report.facts.formFieldCount).toBe(1);
    expect(report.facts.transparencyPages).toEqual([1]);
    expect(item(report, 'transparency').severity).toBe('warn');
    expect(item(report, 'pdfa-id').severity).toBe('fail');
    expect(item(report, 'output-intent').severity).toBe('warn');
  });

  it('reads PDF/A identification and output intents', async () => {
    const file = await build('pdfa.pdf', doc => {
      doc.addPage([595, 842]);
      const ctx = doc.context;
      const xmp = '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/"><pdfaid:part>2</pdfaid:part><pdfaid:conformance>B</pdfaid:conformance></rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>';
      doc.catalog.set(PDFName.of('Metadata'), ctx.register(ctx.stream(xmp, { Type: 'Metadata', Subtype: 'XML' })));
      const icc = ctx.register(ctx.stream(new Uint8Array(8), { N: 3 }));
      doc.catalog.set(PDFName.of('OutputIntents'), ctx.obj([
        { Type: 'OutputIntent', S: 'GTS_PDFA1', OutputConditionIdentifier: PDFString.of('sRGB'), DestOutputProfile: icc },
      ]));
    });
    const report = await runPreflight(file, { profile: 'archive' });
    expect(report.facts.pdfaPart).toBe('2');
    expect(report.facts.pdfaConformance).toBe('B');
    expect(item(report, 'pdfa-id').title).toBe('Claims PDF/A-2b');
    expect(item(report, 'pdfa-id').severity).toBe('info');
    expect(item(report, 'xmp-metadata').severity).toBe('pass');
    expect(item(report, 'output-intent').severity).toBe('pass');
    expect(report.facts.outputIntents[0]).toContain('GTS_PDFA1');
  });

  it('expects bookmarks only above the page threshold', async () => {
    const file = await build('long.pdf', doc => { for (let i = 0; i < 6; i++) doc.addPage([595, 842]); });
    const strict = await runPreflight(file, { profile: 'accessibility', bookmarkPageThreshold: 5 });
    expect(item(strict, 'bookmarks').severity).toBe('warn');
    const relaxed = await runPreflight(file, { profile: 'accessibility' });
    expect(item(relaxed, 'bookmarks').severity).toBe('info');
  });

  it('says "not determined" for an encrypted file instead of passing it', async () => {
    const file = await build('enc.pdf', async doc => {
      const font = await doc.embedFont(StandardFonts.Helvetica);
      doc.addPage([595, 842]).drawText('secret', { x: 50, y: 700, size: 12, font });
      // Only the trailer entry is needed for the file to count as encrypted
      doc.context.trailerInfo.Encrypt = doc.context.register(doc.context.obj({ Filter: 'Standard', V: 1, R: 2 }));
    });
    const report = await runPreflight(file, { profile: 'print' });
    expect(report.facts.encrypted).toBe(true);
    expect(item(report, 'encryption').severity).toBe('fail');
    expect(item(report, 'text-extractable').severity).toBe('unknown');
    expect(item(report, 'image-resolution').severity).toBe('unknown');
    expect(item(report, 'text-extractable').fix).toContain('Decrypt PDF');
    expect(report.quickFixes.title).toBe(false);
    expect(report.summary.unknown).toBeGreaterThanOrEqual(3);
  });

  it('counts the summary and exports JSON and HTML', async () => {
    const file = await build('<report>.pdf', doc => { doc.addPage([595, 842]); });
    const report = await runPreflight(file, { profile: 'screen' });
    const total = Object.values(report.summary).reduce((a, b) => a + b, 0);
    expect(total).toBe(report.items.length);
    expect(JSON.parse(reportToJson(report)).fileName).toBe('<report>.pdf');
    const html = reportToHtml(report);
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('&lt;report&gt;.pdf');
    expect(html).not.toContain('<report>.pdf');
    expect(html).toContain('How to fix');
  });

  it('rejects a file that is not a PDF', async () => {
    await expect(runPreflight(toFile(new Uint8Array([1, 2, 3]), 'x.pdf'))).rejects.toThrow();
  });
});

describe('applyQuickFixes', () => {
  it('sets title, language and DisplayDocTitle', async () => {
    const file = await build('Site_Report_final.pdf', doc => { doc.addPage([595, 842]); doc.addPage([595, 842]); });
    const before = await runPreflight(file, { profile: 'accessibility' });
    expect(before.quickFixes).toEqual({ title: true, language: true, displayDocTitle: true });

    const out = await applyQuickFixes(file, { title: titleFromFileName(file.name), language: 'en-GB', displayDocTitle: true });
    expect(out.success).toBe(true);
    expect(out.filename).toBe('Site_Report_final_fixed.pdf');

    const bytes = await blobBytes(out.result as Blob);
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(2);
    expect(doc.getTitle()).toBe('Site Report final');
    expect((doc.catalog.lookup(PDFName.of('Lang')) as PDFString).decodeText()).toBe('en-GB');
    expect(doc.catalog.getOrCreateViewerPreferences().getDisplayDocTitle()).toBe(true);

    const after = await runPreflight(toFile(bytes, 'fixed.pdf'), { profile: 'accessibility' });
    expect(after.items.find(i => i.id === 'title')!.severity).toBe('pass');
    expect(after.items.find(i => i.id === 'language')!.severity).toBe('pass');
    expect(after.items.find(i => i.id === 'display-doc-title')!.severity).toBe('pass');
    expect(after.quickFixes).toEqual({ title: false, language: false, displayDocTitle: false });
    expect(after.summary.fail).toBeLessThan(before.summary.fail);
  });

  it('applies a single fix without touching the others', async () => {
    const file = await build('one.pdf', doc => { doc.addPage([595, 842]); });
    const out = await applyQuickFixes(file, { language: 'ur' });
    const doc = await PDFDocument.load(await blobBytes(out.result as Blob));
    expect(doc.getTitle()).toBeUndefined();
    expect((doc.catalog.lookup(PDFName.of('Lang')) as PDFString).decodeText()).toBe('ur');
  });

  it('refuses invalid requests', async () => {
    const file = await build('bad.pdf', doc => { doc.addPage([595, 842]); });
    expect((await applyQuickFixes(file, {})).success).toBe(false);
    expect((await applyQuickFixes(file, { language: 'not a code' })).success).toBe(false);
  });
});

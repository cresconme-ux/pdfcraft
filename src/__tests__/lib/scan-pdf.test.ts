import { describe, it, expect } from 'vitest';
import {
  buildJpgZip,
  buildScanPdf,
  computePageLayout,
  sanitizeBaseName,
  SCAN_PAGE_SIZES,
  targetPixelSize,
} from '@/lib/scan/pdf';

// 40 x 60 px solid colour JPEG
const JPEG_B64 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAA8ACgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwCWiiivEPaCiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooA//2Q==';

function jpegBytes(): Uint8Array {
  const bin = atob(JPEG_B64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

describe('scan pdf layout', () => {
  it('auto page wraps the image plus margin', () => {
    const l = computePageLayout(1000, 2000, 'auto', 10);
    expect(l.drawHeight).toBeCloseTo(841.89);
    expect(l.drawWidth).toBeCloseTo(841.89 / 2);
    expect(l.pageWidth).toBeCloseTo(l.drawWidth + 20);
    expect(l.pageHeight).toBeCloseTo(l.drawHeight + 20);
    expect(l.x).toBe(10);
    expect(l.y).toBe(10);
  });

  it('fixed page fits and centres the image, orientation follows the image', () => {
    const p = computePageLayout(1000, 1000, 'a4', 36);
    expect(p.pageWidth).toBeCloseTo(SCAN_PAGE_SIZES.a4.width);
    expect(p.pageHeight).toBeCloseTo(SCAN_PAGE_SIZES.a4.height);
    expect(p.drawWidth).toBeCloseTo(SCAN_PAGE_SIZES.a4.width - 72);
    expect(p.drawWidth).toBeCloseTo(p.drawHeight);
    expect(p.x).toBeCloseTo(36);
    expect(p.y).toBeCloseTo((p.pageHeight - p.drawHeight) / 2);

    const l = computePageLayout(3000, 2000, 'letter', 0);
    expect(l.pageWidth).toBe(792);
    expect(l.pageHeight).toBe(612);
    expect(l.drawWidth).toBeLessThanOrEqual(792 + 1e-6);
    expect(l.drawHeight).toBeLessThanOrEqual(612 + 1e-6);
    expect(l.drawWidth / l.drawHeight).toBeCloseTo(1.5);
  });

  it('computes target pixel size for a DPI and never upscales', () => {
    // A4 with no margin at 150 dpi => ~1240 px wide
    const t = targetPixelSize(2480, 3508, 'a4', 0, 150);
    expect(t.width).toBeGreaterThan(1235);
    expect(t.width).toBeLessThan(1245);
    expect(t.width / t.height).toBeCloseTo(2480 / 3508, 2);
    const small = targetPixelSize(400, 600, 'a4', 0, 300);
    expect(small).toEqual({ width: 400, height: 600 });
  });

  it('sanitises file names', () => {
    expect(sanitizeBaseName('  my/scan:01?.pdf ')).toBe('my scan 01');
    expect(sanitizeBaseName('')).toBe('scan');
    expect(sanitizeBaseName('../..')).toBe('scan');
    expect(sanitizeBaseName('Invoice 2024.PDF')).toBe('Invoice 2024');
  });
});

describe('buildScanPdf', () => {
  it('creates one page per image with the requested page size', async () => {
    const bytes = jpegBytes();
    const progress: number[] = [];
    const pdf = await buildScanPdf(
      [
        { bytes, width: 40, height: 60 },
        { bytes, width: 40, height: 60 },
        { bytes, width: 40, height: 60 },
      ],
      { pageSize: 'a4', margin: 18, title: 'Test scan' },
      (done) => progress.push(done)
    );
    expect(new TextDecoder().decode(pdf.slice(0, 5))).toBe('%PDF-');
    expect(progress).toEqual([1, 2, 3]);

    const { PDFDocument } = await import('pdf-lib');
    const doc = await PDFDocument.load(pdf);
    expect(doc.getPageCount()).toBe(3);
    const { width, height } = doc.getPage(0).getSize();
    expect(width).toBeCloseTo(595.28, 1);
    expect(height).toBeCloseTo(841.89, 1);
    expect(doc.getTitle()).toBe('Test scan');
  });

  it('auto page size follows the image aspect ratio', async () => {
    const pdf = await buildScanPdf([{ bytes: jpegBytes(), width: 40, height: 60 }], { pageSize: 'auto', margin: 0 });
    const { PDFDocument } = await import('pdf-lib');
    const doc = await PDFDocument.load(pdf);
    const { width, height } = doc.getPage(0).getSize();
    expect(height).toBeCloseTo(841.89, 1);
    expect(width / height).toBeCloseTo(40 / 60, 3);
  });

  it('rejects an empty document', async () => {
    await expect(buildScanPdf([], { pageSize: 'a4', margin: 0 })).rejects.toThrow();
    await expect(buildJpgZip([], 'x')).rejects.toThrow();
  });
});

describe('buildJpgZip', () => {
  it('zips numbered JPG files', async () => {
    const bytes = jpegBytes();
    const zipBytes = await buildJpgZip([{ bytes }, { bytes }], 'My Scan.pdf');
    const JSZip = (await import('jszip')).default;
    const zip = await JSZip.loadAsync(zipBytes);
    const names = Object.keys(zip.files).sort();
    expect(names).toEqual(['My Scan-01.jpg', 'My Scan-02.jpg']);
    const back = await zip.file('My Scan-01.jpg')!.async('uint8array');
    expect(back.length).toBe(bytes.length);
  });
});

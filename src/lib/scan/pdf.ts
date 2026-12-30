/**
 * Scan export: JPEG pages -> PDF (pdf-lib) and JPEG pages -> ZIP (jszip).
 */

export type ScanPageSize = 'auto' | 'a4' | 'letter' | 'legal' | 'a3';

/** Page sizes in PDF points (portrait) */
export const SCAN_PAGE_SIZES: Record<Exclude<ScanPageSize, 'auto'>, { width: number; height: number }> = {
  a4: { width: 595.28, height: 841.89 },
  letter: { width: 612, height: 792 },
  legal: { width: 612, height: 1008 },
  a3: { width: 841.89, height: 1190.55 },
};

export const SCAN_PAGE_SIZE_ORDER: readonly ScanPageSize[] = ['auto', 'a4', 'letter', 'legal', 'a3'];

/** Long side used for "auto" pages (A4 long side) */
const AUTO_LONG_SIDE = 841.89;

export interface ScanPdfImage {
  /** JPEG bytes */
  bytes: Uint8Array;
  /** Pixel size (used for layout; the JPEG itself is embedded untouched) */
  width: number;
  height: number;
}

export interface ScanPdfOptions {
  pageSize: ScanPageSize;
  /** Margin in points */
  margin: number;
  title?: string;
}

export interface PageLayout {
  pageWidth: number;
  pageHeight: number;
  x: number;
  y: number;
  drawWidth: number;
  drawHeight: number;
}

/**
 * Where an image of the given pixel size lands on the page.
 * - auto: the page wraps the image (long side = A4 long side) plus the margin
 * - fixed sizes: orientation follows the image, image is fitted inside the margins and centred
 */
export function computePageLayout(
  imageWidth: number,
  imageHeight: number,
  pageSize: ScanPageSize,
  margin: number
): PageLayout {
  const w = Math.max(1, imageWidth);
  const h = Math.max(1, imageHeight);
  const m = Math.max(0, margin);

  if (pageSize === 'auto') {
    const scale = AUTO_LONG_SIDE / Math.max(w, h);
    const drawWidth = w * scale;
    const drawHeight = h * scale;
    return {
      pageWidth: drawWidth + 2 * m,
      pageHeight: drawHeight + 2 * m,
      x: m,
      y: m,
      drawWidth,
      drawHeight,
    };
  }

  const base = SCAN_PAGE_SIZES[pageSize];
  const landscape = w > h;
  const pageWidth = landscape ? base.height : base.width;
  const pageHeight = landscape ? base.width : base.height;
  // Never let the margin swallow the page
  const mm = Math.min(m, Math.min(pageWidth, pageHeight) / 2 - 18);
  const availW = pageWidth - 2 * mm;
  const availH = pageHeight - 2 * mm;
  const scale = Math.min(availW / w, availH / h);
  const drawWidth = w * scale;
  const drawHeight = h * scale;
  return {
    pageWidth,
    pageHeight,
    x: (pageWidth - drawWidth) / 2,
    y: (pageHeight - drawHeight) / 2,
    drawWidth,
    drawHeight,
  };
}

/**
 * Pixel size an image should be resampled to for the requested DPI on its page.
 * Never upscales.
 */
export function targetPixelSize(
  imageWidth: number,
  imageHeight: number,
  pageSize: ScanPageSize,
  margin: number,
  dpi: number
): { width: number; height: number } {
  const layout = computePageLayout(imageWidth, imageHeight, pageSize, margin);
  const wanted = (layout.drawWidth / 72) * dpi;
  const scale = Math.min(1, wanted / Math.max(1, imageWidth));
  return {
    width: Math.max(1, Math.round(imageWidth * scale)),
    height: Math.max(1, Math.round(imageHeight * scale)),
  };
}

/** Strip path separators / reserved characters and the extension from a user supplied name */
export function sanitizeBaseName(name: string, fallback = 'scan'): string {
  const cleaned = name
    .trim()
    .replace(/\.(pdf|zip|jpe?g)$/i, '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+/, '')
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}

/** Build a PDF with one page per JPEG */
export async function buildScanPdf(
  images: readonly ScanPdfImage[],
  options: ScanPdfOptions,
  onProgress?: (done: number, total: number) => void
): Promise<Uint8Array> {
  if (images.length === 0) throw new Error('No pages to export');
  const { PDFDocument } = await import('pdf-lib');
  const doc = await PDFDocument.create();
  if (options.title) doc.setTitle(options.title);
  doc.setCreator('PDFCraft Scan to PDF');
  doc.setProducer('PDFCraft');
  doc.setCreationDate(new Date());

  for (let i = 0; i < images.length; i++) {
    const image = images[i];
    const jpg = await doc.embedJpg(image.bytes);
    const width = image.width || jpg.width;
    const height = image.height || jpg.height;
    const layout = computePageLayout(width, height, options.pageSize, options.margin);
    const page = doc.addPage([layout.pageWidth, layout.pageHeight]);
    page.drawImage(jpg, {
      x: layout.x,
      y: layout.y,
      width: layout.drawWidth,
      height: layout.drawHeight,
    });
    onProgress?.(i + 1, images.length);
  }
  return doc.save();
}

/** ZIP of the pages as numbered JPG files: <base>-01.jpg, <base>-02.jpg, ... */
export async function buildJpgZip(
  images: readonly { bytes: Uint8Array }[],
  baseName: string
): Promise<Uint8Array> {
  if (images.length === 0) throw new Error('No pages to export');
  const JSZip = (await import('jszip')).default;
  const zip = new JSZip();
  const digits = Math.max(2, String(images.length).length);
  const base = sanitizeBaseName(baseName);
  images.forEach((image, i) => {
    zip.file(`${base}-${String(i + 1).padStart(digits, '0')}.jpg`, image.bytes);
  });
  return zip.generateAsync({ type: 'uint8array', compression: 'STORE' });
}

'use client';

import { getTesseractAssetOptions } from '@/lib/pdf/tesseract-assets';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Eraser,
  FileDown,
  FileText,
  Languages,
  Loader2,
  PenLine,
  RefreshCw,
  RotateCcw,
  RotateCw,
  ScanText,
  Sheet,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  SquareDashed,
  Trash2,
  Wand2,
  X,
  ZoomIn,
  ZoomOut,
  Check,
} from 'lucide-react';
import { FileUploader } from '../FileUploader';
import { ProcessingProgress } from '../ProcessingProgress';
import { DownloadButton } from '../DownloadButton';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { loadPdfjs } from '@/lib/pdf/loader';
import {
  OCR_LANGUAGES,
  OCR_LANGUAGE_NAMES,
  type OCRLanguage,
  detectFileType,
  getDefaultOcrLanguages,
  getTesseractParameters,
  preprocessCanvas,
  readFileAsUint8Array,
} from '@/lib/pdf/processors/ocr';
import {
  type AreaType,
  type BBox,
  type OcrEdArea,
  type OcrEdBlock,
  type OcrEdLine,
  type OcrEdPage,
  type WordRef,
  DEFAULT_CONFIDENCE_THRESHOLD,
  buildBlocksFromTesseract,
  buildPageModel,
  bboxContainsPoint,
  clampBBox,
  confirmWord,
  createEmptyPage,
  deleteBlock,
  deleteWord,
  estimateSkewAngle,
  findWord,
  getLineText,
  getPageStats,
  getWordRangesInLine,
  isRtlText,
  listLowConfidenceWords,
  mergeRegionResult,
  newOcrId,
  nextLowConfidenceWord,
  otsuThreshold,
  replaceLineText,
  replaceWordText,
  setBlockType,
  setPageVerified,
} from '@/lib/pdf/ocr-editor/model';
import {
  type SearchablePdfPage,
  buildCsvBlob,
  buildDocxBlob,
  buildSearchablePdfBlob,
  buildTextBlob,
  countTables,
} from '@/lib/pdf/ocr-editor/export';

export interface OcrEditorToolProps {
  className?: string;
}

type FilterMode = 'none' | 'grayscale' | 'contrast' | 'binarize';
type Rotation = 0 | 90 | 180 | 270;

interface EditorPage {
  key: string;
  source: { kind: 'pdf'; index: number } | { kind: 'image'; file: File };
  rotation: Rotation;
  /** Detected skew in degrees (0 = no deskew applied) */
  skew: number;
  filter: FilterMode;
  /** Recognition areas drawn before recognition */
  areas: OcrEdArea[];
  model: OcrEdPage | null;
}

interface PageView {
  key: string;
  url: string;
  width: number;
  height: number;
}

interface BusyState {
  kind: 'load' | 'ocr' | 'export';
  progress: number;
  message: string;
}

interface ExportResult {
  blob: Blob;
  filename: string;
}

const ACCEPTED = [
  'application/pdf', '.pdf',
  'image/png', '.png',
  'image/jpeg', '.jpg', '.jpeg',
  'image/webp', '.webp',
  'image/bmp', '.bmp',
];

/** Longest side of the raster handed to the OCR engine */
const TARGET_RASTER_SIDE = 2200;
const MAX_IMAGE_SIDE = 3200;
const REGION_PADDING = 12;
const PSM_AUTO = '3';
const PSM_SINGLE_BLOCK = '6';
const CANCELLED = 'ocr-editor-cancelled';

const AREA_COLORS: Record<AreaType, string> = {
  text: '#2563eb',
  table: '#059669',
  picture: '#64748b',
};

// ---------------------------------------------------------------------------
// Canvas helpers (browser only)
// ---------------------------------------------------------------------------

function createCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas;
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      blob => (blob ? resolve(blob) : reject(new Error('Could not encode the page image'))),
      type,
      quality
    );
  });
}

async function imageFileToCanvas(file: File): Promise<HTMLCanvasElement> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error(`Could not read image: ${file.name}`));
      img.src = url;
    });
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(w, h));
    const canvas = createCanvas(w * scale, h * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas is not available');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Rotate by quarter turns and straighten by the detected skew, on white */
function applyGeometry(base: HTMLCanvasElement, rotation: Rotation, skew: number): HTMLCanvasElement {
  if (rotation === 0 && skew === 0) return base;
  const swap = rotation % 180 !== 0;
  const canvas = createCanvas(swap ? base.height : base.width, swap ? base.width : base.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) return base;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate(((rotation - skew) * Math.PI) / 180);
  ctx.drawImage(base, -base.width / 2, -base.height / 2);
  return canvas;
}

/** Copy of the canvas with the chosen clean-up filter (the input is not changed) */
function applyFilter(source: HTMLCanvasElement, filter: FilterMode): HTMLCanvasElement {
  if (filter === 'none') return source;
  const canvas = createCanvas(source.width, source.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return source;
  ctx.drawImage(source, 0, 0);

  if (filter === 'contrast') {
    preprocessCanvas(canvas);
    return canvas;
  }

  try {
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const data = imageData.data;
    let threshold = 128;
    if (filter === 'binarize') {
      const histogram = new Array<number>(256).fill(0);
      for (let i = 0; i < data.length; i += 4) {
        histogram[Math.round((data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000)]++;
      }
      threshold = otsuThreshold(histogram);
    }
    for (let i = 0; i < data.length; i += 4) {
      const lum = (data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000;
      const value = filter === 'binarize' ? (lum > threshold ? 255 : 0) : lum;
      data[i] = value;
      data[i + 1] = value;
      data[i + 2] = value;
    }
    ctx.putImageData(imageData, 0, 0);
  } catch {
    // keep the unfiltered copy
  }
  return canvas;
}

/** Skew of the text lines on a canvas, in degrees (see estimateSkewAngle) */
function detectSkew(source: HTMLCanvasElement): number {
  const scale = Math.min(1, 600 / Math.max(source.width, source.height));
  const small = createCanvas(source.width * scale, source.height * scale);
  const ctx = small.getContext('2d', { willReadFrequently: true });
  if (!ctx) return 0;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, small.width, small.height);
  ctx.drawImage(source, 0, 0, small.width, small.height);
  const { data } = ctx.getImageData(0, 0, small.width, small.height);
  const lum = new Uint8Array(small.width * small.height);
  const histogram = new Array<number>(256).fill(0);
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    lum[p] = Math.round((data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000);
    histogram[lum[p]]++;
  }
  const threshold = otsuThreshold(histogram);
  for (let p = 0; p < lum.length; p++) lum[p] = lum[p] <= threshold ? 1 : 0;
  return estimateSkewAngle(lum, small.width, small.height);
}

function cropCanvas(source: HTMLCanvasElement, box: BBox, padding: number) {
  const x0 = Math.max(0, Math.floor(box.x0));
  const y0 = Math.max(0, Math.floor(box.y0));
  const x1 = Math.min(source.width, Math.ceil(box.x1));
  const y1 = Math.min(source.height, Math.ceil(box.y1));
  const canvas = createCanvas(x1 - x0 + padding * 2, y1 - y0 + padding * 2);
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(source, x0, y0, x1 - x0, y1 - y0, padding, padding, x1 - x0, y1 - y0);
  }
  return { canvas, offsetX: x0 - padding, offsetY: y0 - padding };
}

function baseName(name: string): string {
  return name.replace(/\.(pdf|png|jpe?g|webp|bmp)$/i, '') || 'document';
}

// ---------------------------------------------------------------------------
// Line editor
// ---------------------------------------------------------------------------

interface LineEditorProps {
  line: OcrEdLine;
  threshold: number;
  selected: boolean;
  selectedWordId: string | null;
  disabled: boolean;
  ariaLabel: string;
  onCommit: (lineId: string, text: string) => void;
  onFocusLine: (lineId: string) => void;
  onSelectWord: (wordId: string) => void;
  registerInput: (lineId: string, el: HTMLInputElement | null) => void;
}

const LineEditor = React.memo(function LineEditor({
  line,
  threshold,
  selected,
  selectedWordId,
  disabled,
  ariaLabel,
  onCommit,
  onFocusLine,
  onSelectWord,
  registerInput,
}: LineEditorProps) {
  const text = getLineText(line);
  const [draft, setDraft] = useState(text);
  useEffect(() => setDraft(text), [text]);

  const lowWords = line.words.filter(w => w.confidence < threshold);
  const commit = () => {
    if (draft !== text) onCommit(line.id, draft);
  };

  return (
    <div
      className={`rounded-lg px-1.5 py-1 transition-colors ${
        selected ? 'bg-[hsl(var(--color-primary)/0.08)]' : ''
      }`}
    >
      <input
        ref={el => registerInput(line.id, el)}
        type="text"
        value={draft}
        dir={isRtlText(draft) ? 'rtl' : 'ltr'}
        disabled={disabled}
        aria-label={ariaLabel}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        onChange={e => setDraft(e.target.value)}
        onFocus={() => onFocusLine(line.id)}
        onBlur={commit}
        onKeyDown={e => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commit();
          } else if (e.key === 'Escape') {
            setDraft(text);
          }
        }}
        className={`w-full min-h-[40px] rounded-lg border bg-[hsl(var(--color-card))] px-2.5 py-1.5 text-sm text-[hsl(var(--color-foreground))] outline-none focus:ring-2 focus:ring-[hsl(var(--color-ring))] ${
          lowWords.length > 0
            ? 'border-amber-400'
            : selected
              ? 'border-[hsl(var(--color-primary))]'
              : 'border-[hsl(var(--color-border))]'
        }`}
      />
      {lowWords.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-1">
          {lowWords.map(word => (
            <button
              key={word.id}
              type="button"
              disabled={disabled}
              onClick={() => onSelectWord(word.id)}
              className={`rounded-md border px-1.5 py-0.5 text-[11px] font-medium ${
                word.id === selectedWordId
                  ? 'border-amber-600 bg-amber-200 text-amber-950'
                  : 'border-amber-300 bg-amber-50 text-amber-900'
              }`}
            >
              {word.text} · {word.confidence}%
            </button>
          ))}
        </div>
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// Tool
// ---------------------------------------------------------------------------

export function OcrEditorTool({ className = '' }: OcrEditorToolProps) {
  const t = useTranslations('common');
  const locale = useLocale();

  const [fileName, setFileName] = useState('');
  const [pages, setPages] = useState<EditorPage[]>([]);
  const [current, setCurrent] = useState(0);
  const [languages, setLanguages] = useState<OCRLanguage[]>(() => getDefaultOcrLanguages(locale));
  const [threshold, setThreshold] = useState(DEFAULT_CONFIDENCE_THRESHOLD);
  const [areaType, setAreaType] = useState<AreaType>('text');
  const [drawMode, setDrawMode] = useState(false);
  const [showAllWords, setShowAllWords] = useState(true);
  const [zoom, setZoom] = useState(1);
  const [view, setView] = useState<PageView | null>(null);
  const [viewLoading, setViewLoading] = useState(false);
  const [busy, setBusy] = useState<BusyState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selWordId, setSelWordId] = useState<string | null>(null);
  const [selLineId, setSelLineId] = useState<string | null>(null);
  const [selBlockId, setSelBlockId] = useState<string | null>(null);
  const [selTick, setSelTick] = useState(0);
  const [wordDraft, setWordDraft] = useState('');
  const [dragRect, setDragRect] = useState<BBox | null>(null);
  const [confirmRerun, setConfirmRerun] = useState(false);
  const [exported, setExported] = useState<ExportResult | null>(null);

  const pagesRef = useRef<EditorPage[]>([]);
  pagesRef.current = pages;
  const pdfRef = useRef<any>(null);
  const pdfBytesRef = useRef<Uint8Array | null>(null);
  const baseCacheRef = useRef<Map<string, { canvas: HTMLCanvasElement; ptPerPx: number }>>(new Map());
  const workerRef = useRef<{ worker: any; langs: string; psm: string } | null>(null);
  const loggerRef = useRef<(m: any) => void>(() => {});
  const cancelRef = useRef<{ cancelled: boolean; reject: ((e: Error) => void) | null }>({
    cancelled: false,
    reject: null,
  });
  const svgRef = useRef<SVGSVGElement | null>(null);
  const selRectRef = useRef<SVGRectElement | null>(null);
  const lineInputsRef = useRef<Map<string, HTMLInputElement>>(new Map());
  const dragRef = useRef<{ pointerId: number; x: number; y: number; cx: number; cy: number; drawing: boolean } | null>(null);
  const focusRequestRef = useRef<{ wordId: string; focus: boolean } | null>(null);

  const page: EditorPage | undefined = pages[current];
  const model = page?.model || null;
  const isBusy = busy !== null;

  // -- resources -----------------------------------------------------------

  const terminateWorker = useCallback(async () => {
    const entry = workerRef.current;
    workerRef.current = null;
    if (entry) {
      try {
        await entry.worker.terminate();
      } catch {
        // already gone
      }
    }
  }, []);

  useEffect(() => {
    return () => {
      cancelRef.current.cancelled = true;
      void terminateWorker();
      try {
        pdfRef.current?.destroy?.();
      } catch {
        // ignore
      }
    };
  }, [terminateWorker]);

  useEffect(() => {
    return () => {
      if (view?.url) URL.revokeObjectURL(view.url);
    };
  }, [view?.url]);

  const getBase = useCallback(async (p: EditorPage) => {
    const cache = baseCacheRef.current;
    const hit = cache.get(p.key);
    if (hit) {
      cache.delete(p.key);
      cache.set(p.key, hit);
      return hit;
    }

    let entry: { canvas: HTMLCanvasElement; ptPerPx: number };
    if (p.source.kind === 'pdf') {
      const pdfPage = await pdfRef.current.getPage(p.source.index + 1);
      const size = pdfPage.getViewport({ scale: 1 });
      const scale = Math.max(1, Math.min(3, TARGET_RASTER_SIDE / Math.max(size.width, size.height)));
      const viewport = pdfPage.getViewport({ scale });
      const canvas = createCanvas(viewport.width, viewport.height);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas is not available');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await pdfPage.render({ canvasContext: ctx, viewport }).promise;
      entry = { canvas, ptPerPx: size.width / canvas.width };
    } else {
      const canvas = await imageFileToCanvas(p.source.file);
      const longSide = Math.max(canvas.width, canvas.height);
      // Scans carry no reliable size: fit large images to an A4-sized page
      entry = { canvas, ptPerPx: longSide > 842 ? 842 / longSide : 1 };
    }

    cache.set(p.key, entry);
    while (cache.size > 3) {
      cache.delete(cache.keys().next().value as string);
    }
    return entry;
  }, []);

  const getGeometry = useCallback(
    async (p: EditorPage) => {
      const base = await getBase(p);
      return { canvas: applyGeometry(base.canvas, p.rotation, p.skew), ptPerPx: base.ptPerPx };
    },
    [getBase]
  );

  // -- page view -----------------------------------------------------------

  const pageKey = page?.key;
  const pageRotation = page?.rotation;
  const pageSkew = page?.skew;
  const pageFilter = page?.filter;

  useEffect(() => {
    const p = pagesRef.current.find(x => x.key === pageKey);
    if (!p) {
      setView(null);
      return;
    }
    let stale = false;
    setViewLoading(true);
    (async () => {
      try {
        const geo = await getGeometry(p);
        const shown = applyFilter(geo.canvas, p.filter);
        const blob = await canvasToBlob(shown, 'image/jpeg', 0.85);
        if (stale) return;
        setView({ key: p.key, url: URL.createObjectURL(blob), width: geo.canvas.width, height: geo.canvas.height });
      } catch (err) {
        if (!stale) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!stale) setViewLoading(false);
      }
    })();
    return () => {
      stale = true;
    };
  }, [pageKey, pageRotation, pageSkew, pageFilter, getGeometry]);

  // -- state helpers -------------------------------------------------------

  const updatePage = useCallback((key: string, fn: (p: EditorPage) => EditorPage) => {
    setPages(prev => prev.map(p => (p.key === key ? fn(p) : p)));
  }, []);

  const updateModel = useCallback(
    (key: string, fn: (m: OcrEdPage) => OcrEdPage) => {
      updatePage(key, p => (p.model ? { ...p, model: fn(p.model) } : p));
      setExported(null);
    },
    [updatePage]
  );

  const clearSelection = useCallback(() => {
    setSelWordId(null);
    setSelLineId(null);
    setSelBlockId(null);
  }, []);

  useEffect(() => {
    clearSelection();
    setConfirmRerun(false);
    setNotice(null);
    setDragRect(null);
  }, [current, clearSelection]);

  // Keep the word editor in step with the selected word
  const selectedWord: WordRef | null = useMemo(
    () => (model && selWordId ? findWord(model, selWordId) : null),
    [model, selWordId]
  );
  useEffect(() => {
    setWordDraft(selectedWord?.text || '');
  }, [selectedWord?.wordId, selectedWord?.text]);

  // After a selection change: bring the box and its text into view
  useEffect(() => {
    const request = focusRequestRef.current;
    if (!request || request.wordId !== selWordId || !model) return;
    focusRequestRef.current = null;
    const ref = findWord(model, request.wordId);
    if (!ref) return;

    try {
      selRectRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    } catch {
      // older engines cannot scroll to SVG elements
    }
    const input = lineInputsRef.current.get(ref.lineId);
    if (!input) return;
    input.scrollIntoView({ block: 'nearest' });
    if (request.focus) {
      input.focus({ preventScroll: true });
      const block = model.blocks.find(b => b.id === ref.blockId);
      const line = block?.lines.find(l => l.id === ref.lineId);
      const range = line && getWordRangesInLine(line).find(r => r.wordId === ref.wordId);
      if (range) {
        try {
          input.setSelectionRange(range.start, range.end);
        } catch {
          // ignore
        }
      }
    }
  }, [selWordId, selTick, model]);

  const selectWord = useCallback((ref: WordRef, focus: boolean) => {
    focusRequestRef.current = { wordId: ref.wordId, focus };
    setSelWordId(ref.wordId);
    setSelLineId(ref.lineId);
    setSelBlockId(ref.blockId);
    setSelTick(n => n + 1);
  }, []);

  // -- loading -------------------------------------------------------------

  const resetAll = useCallback(async () => {
    cancelRef.current.cancelled = true;
    cancelRef.current.reject?.(new Error(CANCELLED));
    await terminateWorker();
    try {
      await pdfRef.current?.destroy?.();
    } catch {
      // ignore
    }
    pdfRef.current = null;
    pdfBytesRef.current = null;
    baseCacheRef.current.clear();
    lineInputsRef.current.clear();
    setPages([]);
    setCurrent(0);
    setFileName('');
    setView(null);
    setBusy(null);
    setError(null);
    setNotice(null);
    setExported(null);
    setZoom(1);
    setDrawMode(false);
  }, [terminateWorker]);

  const handleFilesSelected = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      setError(null);
      setBusy({ kind: 'load', progress: 10, message: t('ocrEditor.loadingDocument') });
      try {
        const types = await Promise.all(files.map(f => detectFileType(f)));
        const pdfIndex = types.indexOf('pdf');
        const blank = { rotation: 0 as Rotation, skew: 0, filter: 'none' as FilterMode, areas: [], model: null };

        if (pdfIndex >= 0) {
          const file = files[pdfIndex];
          const bytes = await readFileAsUint8Array(file);
          pdfBytesRef.current = bytes.slice();
          const pdfjs = await loadPdfjs();
          const pdf = await pdfjs.getDocument({ data: bytes }).promise;
          pdfRef.current = pdf;
          setFileName(file.name);
          setPages(
            Array.from({ length: pdf.numPages }, (_, index) => ({
              key: newOcrId('p'),
              source: { kind: 'pdf' as const, index },
              ...blank,
            }))
          );
        } else {
          const images = files.filter((_, i) => types[i] === 'image');
          if (images.length === 0) throw new Error(t('ocrEditor.unsupportedFile'));
          setFileName(images[0].name);
          setPages(
            images.map(file => ({
              key: newOcrId('p'),
              source: { kind: 'image' as const, file },
              ...blank,
            }))
          );
        }
        setCurrent(0);
        setExported(null);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setError(/password/i.test(message) ? t('ocrEditor.passwordProtected') : message || t('ocrEditor.loadFailed'));
        pdfRef.current = null;
        pdfBytesRef.current = null;
        setPages([]);
      } finally {
        setBusy(null);
      }
    },
    [t]
  );

  // -- pre-processing ------------------------------------------------------

  const changeGeometry = useCallback(
    (key: string, change: Partial<Pick<EditorPage, 'rotation' | 'skew'>>) => {
      updatePage(key, p => ({ ...p, ...change, model: null, areas: [] }));
      clearSelection();
      setExported(null);
    },
    [updatePage, clearSelection]
  );

  const rotatePage = (delta: 90 | -90) => {
    if (!page) return;
    const rotation = ((((page.rotation + delta) % 360) + 360) % 360) as Rotation;
    changeGeometry(page.key, { rotation });
  };

  const autoDeskew = async () => {
    if (!page) return;
    setNotice(null);
    try {
      const base = await getBase(page);
      const upright = applyGeometry(base.canvas, page.rotation, 0);
      const angle = detectSkew(upright);
      if (Math.abs(angle) < 0.2) {
        setNotice(t('ocrEditor.noSkewDetected'));
        if (page.skew !== 0) changeGeometry(page.key, { skew: 0 });
      } else {
        changeGeometry(page.key, { skew: angle });
        setNotice(t('ocrEditor.deskewApplied', { angle: angle.toFixed(1) }));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const setFilter = (filter: FilterMode, all: boolean) => {
    if (!page) return;
    if (all) setPages(prev => prev.map(p => ({ ...p, filter })));
    else updatePage(page.key, p => ({ ...p, filter }));
  };

  const toggleLanguage = (lang: OCRLanguage) => {
    setLanguages(prev => {
      if (prev.includes(lang)) return prev.length > 1 ? prev.filter(l => l !== lang) : prev;
      return [...prev, lang];
    });
  };

  // -- recognition ---------------------------------------------------------

  const withCancel = useCallback(<T,>(promise: Promise<T>): Promise<T> => {
    return Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        cancelRef.current.reject = reject;
        if (cancelRef.current.cancelled) reject(new Error(CANCELLED));
      }),
    ]);
  }, []);

  const getWorker = useCallback(
    async (langs: OCRLanguage[]) => {
      const key = langs.join('+') || 'eng';
      if (workerRef.current && workerRef.current.langs === key) return workerRef.current;
      await terminateWorker();
      const Tesseract = await import('tesseract.js');
      const worker = await withCancel(
        Tesseract.createWorker(key, 1, {
          ...getTesseractAssetOptions(key.split('+')),
          logger: (m: any) => loggerRef.current(m),
        }) as Promise<any>
      );
      workerRef.current = { worker, langs: key, psm: '' };
      return workerRef.current;
    },
    [terminateWorker, withCancel]
  );

  /** Recognise a canvas with the given page segmentation mode */
  const recognizeCanvas = useCallback(
    async (canvas: HTMLCanvasElement, langs: OCRLanguage[], region: boolean) => {
      const entry = await getWorker(langs);
      const params = getTesseractParameters(langs) || {};
      // Vertical Japanese keeps the mode chosen by the shared OCR settings
      const psm = params.tessedit_pageseg_mode || (region ? PSM_SINGLE_BLOCK : PSM_AUTO);
      if (entry.psm !== psm) {
        await withCancel(entry.worker.setParameters({ ...params, tessedit_pageseg_mode: psm }));
        entry.psm = psm;
      }
      // tesseract.js v6 only returns the blocks tree when it is asked for
      const result: any = await withCancel(entry.worker.recognize(canvas, {}, { text: true, blocks: true }));
      return result.data;
    },
    [getWorker, withCancel]
  );

  const recognizeRegion = useCallback(
    async (ocrCanvas: HTMLCanvasElement, bbox: BBox, type: AreaType, langs: OCRLanguage[]): Promise<OcrEdBlock[]> => {
      if (type === 'picture') return [];
      const crop = cropCanvas(ocrCanvas, bbox, REGION_PADDING);
      const data = await recognizeCanvas(crop.canvas, langs, true);
      return buildBlocksFromTesseract(data, { offsetX: crop.offsetX, offsetY: crop.offsetY, type });
    },
    [recognizeCanvas]
  );

  const beginRun = () => {
    cancelRef.current = { cancelled: false, reject: null };
    setError(null);
    setNotice(null);
    setExported(null);
    setConfirmRerun(false);
  };

  const finishRun = (err: unknown) => {
    loggerRef.current = () => {};
    setBusy(null);
    if (err && !(err instanceof Error && err.message === CANCELLED)) {
      setError(err instanceof Error ? err.message || t('ocrEditor.recognitionFailed') : t('ocrEditor.recognitionFailed'));
    }
  };

  const recognizePages = async (indices: number[]) => {
    if (indices.length === 0 || isBusy) return;
    beginRun();
    clearSelection();
    const langs = languages;
    const total = indices.length;
    setBusy({ kind: 'ocr', progress: 1, message: t('ocrEditor.loadingEngine') });

    try {
      for (let n = 0; n < total; n++) {
        if (cancelRef.current.cancelled) throw new Error(CANCELLED);
        const p = pagesRef.current[indices[n]];
        if (!p) continue;
        const pageNumber = indices[n] + 1;
        const steps = Math.max(1, p.areas.filter(a => a.type !== 'picture').length);
        let step = 0;
        loggerRef.current = (m: any) => {
          if (!m || cancelRef.current.cancelled) return;
          const recognising = m.status === 'recognizing text';
          const fraction = recognising ? (step + (m.progress || 0)) / steps : 0;
          setBusy({
            kind: 'ocr',
            progress: Math.min(99, Math.round(((n + fraction) / total) * 100)),
            message: recognising
              ? t('ocrEditor.recognizingPage', { page: pageNumber, total: pagesRef.current.length })
              : t('ocrEditor.loadingEngine'),
          });
        };

        const geo = await getGeometry(p);
        const ocrCanvas = applyFilter(geo.canvas, p.filter);
        const size = { width: geo.canvas.width, height: geo.canvas.height };

        let next: OcrEdPage;
        if (p.areas.length === 0) {
          next = buildPageModel(await recognizeCanvas(ocrCanvas, langs, false), size);
        } else {
          next = createEmptyPage(size);
          const ordered = [...p.areas].sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);
          for (const area of ordered) {
            const blocks = await recognizeRegion(ocrCanvas, area.bbox, area.type, langs);
            if (area.type !== 'picture') step++;
            next = mergeRegionResult(next, area.bbox, area.type, blocks);
          }
        }
        if (cancelRef.current.cancelled) throw new Error(CANCELLED);
        updatePage(p.key, old => ({ ...old, model: { ...next, verified: false }, areas: [] }));
      }
      finishRun(null);
    } catch (err) {
      finishRun(err);
    }
  };

  /** (Re)recognise one region of the current, already recognised page */
  const recognizeRegionOnPage = async (bbox: BBox, type: AreaType) => {
    const p = page;
    if (!p || !p.model || isBusy) return;
    beginRun();
    try {
      let blocks: OcrEdBlock[] = [];
      if (type !== 'picture') {
        setBusy({ kind: 'ocr', progress: 1, message: t('ocrEditor.loadingEngine') });
        loggerRef.current = (m: any) => {
          if (!m || cancelRef.current.cancelled) return;
          const recognising = m.status === 'recognizing text';
          setBusy({
            kind: 'ocr',
            progress: recognising ? Math.min(99, Math.round((m.progress || 0) * 100)) : 1,
            message: recognising ? t('ocrEditor.recognizingArea') : t('ocrEditor.loadingEngine'),
          });
        };
        const geo = await getGeometry(p);
        blocks = await recognizeRegion(applyFilter(geo.canvas, p.filter), bbox, type, languages);
        if (cancelRef.current.cancelled) throw new Error(CANCELLED);
        if (blocks.length === 0) setNotice(t('ocrEditor.nothingFoundInArea'));
      }
      updateModel(p.key, m => mergeRegionResult(m, bbox, type, blocks));
      clearSelection();
      finishRun(null);
    } catch (err) {
      finishRun(err);
    }
  };

  const cancelRun = () => {
    cancelRef.current.cancelled = true;
    cancelRef.current.reject?.(new Error(CANCELLED));
    // Stopping the worker is the only way to abort a page that is being read
    void terminateWorker();
    loggerRef.current = () => {};
    setBusy(null);
  };

  const recognizeCurrent = () => {
    if (!page) return;
    if (page.model && !confirmRerun) {
      setConfirmRerun(true);
      return;
    }
    void recognizePages([current]);
  };

  const pendingIndices = useMemo(
    () => pages.map((p, i) => (p.model ? -1 : i)).filter(i => i >= 0),
    [pages]
  );

  // -- image interaction ---------------------------------------------------

  const toImagePoint = (e: React.PointerEvent) => {
    const svg = svgRef.current;
    if (!svg || !view) return null;
    const rect = svg.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    return {
      x: Math.max(0, Math.min(view.width, ((e.clientX - rect.left) / rect.width) * view.width)),
      y: Math.max(0, Math.min(view.height, ((e.clientY - rect.top) / rect.height) * view.height)),
    };
  };

  const handlePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (isBusy || !view || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const pt = toImagePoint(e);
    if (!pt) return;
    // A mouse can always drag out an area; fingers scroll unless draw mode is on
    const canDraw = drawMode || e.pointerType === 'mouse';
    dragRef.current = { pointerId: e.pointerId, x: pt.x, y: pt.y, cx: e.clientX, cy: e.clientY, drawing: false };
    if (canDraw) {
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    }
  };

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const canDraw = drawMode || e.pointerType === 'mouse';
    if (!canDraw) return;
    if (!drag.drawing && Math.hypot(e.clientX - drag.cx, e.clientY - drag.cy) < 6) return;
    const pt = toImagePoint(e);
    if (!pt) return;
    drag.drawing = true;
    setDragRect({ x0: drag.x, y0: drag.y, x1: pt.x, y1: pt.y });
  };

  const hitTest = (x: number, y: number) => {
    if (!page) return;
    if (model) {
      let lineHit: { block: OcrEdBlock; line: OcrEdLine } | null = null;
      let blockHit: OcrEdBlock | null = null;
      for (const block of model.blocks) {
        if (!bboxContainsPoint(block.bbox, x, y)) continue;
        blockHit = blockHit || block;
        for (const line of block.lines) {
          if (!bboxContainsPoint(line.bbox, x, y)) continue;
          lineHit = lineHit || { block, line };
          const word = line.words.find(w => bboxContainsPoint(w.bbox, x, y));
          if (word) return { block, line, word };
        }
      }
      if (lineHit) return { ...lineHit, word: null };
      if (blockHit) return { block: blockHit, line: null, word: null };
    }
    return null;
  };

  const handlePointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    const pt = toImagePoint(e);
    setDragRect(null);
    if (!page || !view || !pt) return;

    if (drag.drawing) {
      const box = clampBBox({ x0: drag.x, y0: drag.y, x1: pt.x, y1: pt.y }, view.width, view.height);
      const minSide = Math.max(8, view.width * 0.008);
      if (box.x1 - box.x0 < minSide || box.y1 - box.y0 < minSide) return;
      if (page.model) {
        void recognizeRegionOnPage(box, areaType);
      } else {
        updatePage(page.key, p => ({
          ...p,
          areas: [...p.areas, { id: newOcrId('a'), type: areaType, bbox: box }],
        }));
      }
      return;
    }

    // A tap: select what is under the pointer
    if (Math.hypot(e.clientX - drag.cx, e.clientY - drag.cy) > 10) return;
    const hit = hitTest(pt.x, pt.y);
    if (!hit) {
      clearSelection();
      return;
    }
    const focus = e.pointerType === 'mouse';
    if (hit.word && hit.line) {
      selectWord(
        {
          blockId: hit.block.id,
          lineId: hit.line.id,
          wordId: hit.word.id,
          text: hit.word.text,
          confidence: hit.word.confidence,
          bbox: hit.word.bbox,
        },
        focus
      );
    } else {
      setSelWordId(null);
      setSelBlockId(hit.block.id);
      setSelLineId(hit.line ? hit.line.id : null);
      const input = hit.line ? lineInputsRef.current.get(hit.line.id) : null;
      if (input) {
        input.scrollIntoView({ block: 'nearest' });
        if (focus) input.focus({ preventScroll: true });
      }
    }
  };

  const handlePointerCancel = () => {
    dragRef.current = null;
    setDragRect(null);
  };

  // -- review actions ------------------------------------------------------

  const currentKey = page?.key || '';

  const handleLineCommit = useCallback(
    (lineId: string, text: string) => {
      updateModel(currentKey, m => replaceLineText(m, lineId, text));
      setSelWordId(null);
    },
    [currentKey, updateModel]
  );

  const handleLineFocus = useCallback((lineId: string) => {
    setSelLineId(lineId);
    const p = pagesRef.current.find(x => x.model?.blocks.some(b => b.lines.some(l => l.id === lineId)));
    const block = p?.model?.blocks.find(b => b.lines.some(l => l.id === lineId));
    setSelBlockId(block ? block.id : null);
    setSelWordId(prev => {
      if (!prev) return prev;
      const line = block?.lines.find(l => l.id === lineId);
      return line?.words.some(w => w.id === prev) ? prev : null;
    });
  }, []);

  const handleChipSelect = useCallback(
    (wordId: string) => {
      const p = pagesRef.current.find(x => x.key === currentKey);
      const ref = p?.model ? findWord(p.model, wordId) : null;
      if (ref) selectWord(ref, true);
    },
    [currentKey, selectWord]
  );

  const registerInput = useCallback((lineId: string, el: HTMLInputElement | null) => {
    if (el) lineInputsRef.current.set(lineId, el);
    else lineInputsRef.current.delete(lineId);
  }, []);

  const lowWords = useMemo(() => (model ? listLowConfidenceWords(model, threshold) : []), [model, threshold]);
  const lowIndex = selWordId ? lowWords.findIndex(w => w.wordId === selWordId) : -1;
  const stats = useMemo(() => (model ? getPageStats(model, threshold) : null), [model, threshold]);

  const goToLowWord = (direction: 1 | -1) => {
    if (!model) return;
    const ref = nextLowConfidenceWord(model, threshold, selWordId, direction);
    if (ref) selectWord(ref, true);
  };

  const applyWordDraft = () => {
    if (!page || !selectedWord) return;
    const id = selectedWord.wordId;
    if (wordDraft.trim() === selectedWord.text) updateModel(page.key, m => confirmWord(m, id));
    else updateModel(page.key, m => replaceWordText(m, id, wordDraft));
    if (!wordDraft.trim()) setSelWordId(null);
  };

  const removeSelectedWord = () => {
    if (!page || !selectedWord) return;
    const id = selectedWord.wordId;
    updateModel(page.key, m => deleteWord(m, id));
    setSelWordId(null);
  };

  const verifiedCount = pages.filter(p => p.model?.verified).length;
  const recognisedCount = pages.filter(p => p.model).length;
  const tableCount = useMemo(() => countTables(pages.map(p => p.model)), [pages]);

  // -- export --------------------------------------------------------------

  const runExport = async (kind: 'pdf' | 'txt' | 'docx' | 'csv') => {
    if (isBusy || pages.length === 0) return;
    setError(null);
    setExported(null);
    const name = baseName(fileName);
    const models = pages.map(p => p.model);
    setBusy({ kind: 'export', progress: 5, message: t('ocrEditor.exporting') });
    try {
      if (kind === 'txt') {
        setExported({ blob: buildTextBlob(models), filename: `${name}_ocr.txt` });
      } else if (kind === 'csv') {
        setExported({ blob: buildCsvBlob(models), filename: `${name}_tables.csv` });
      } else if (kind === 'docx') {
        setExported({ blob: await buildDocxBlob(models, { title: name }), filename: `${name}_ocr.docx` });
      } else {
        const specs: SearchablePdfPage[] = [];
        for (const p of pages) {
          let widthPt: number;
          let heightPt: number;
          if (p.source.kind === 'pdf') {
            const pdfPage = await pdfRef.current.getPage(p.source.index + 1);
            const size = pdfPage.getViewport({ scale: 1 });
            widthPt = size.width;
            heightPt = size.height;
          } else {
            const base = await getBase(p);
            widthPt = base.canvas.width * base.ptPerPx;
            heightPt = base.canvas.height * base.ptPerPx;
          }
          if (p.rotation % 180 !== 0) [widthPt, heightPt] = [heightPt, widthPt];

          specs.push({
            model: p.model,
            widthPt,
            heightPt,
            // The original page can be kept only when its geometry was not changed
            sourcePageIndex:
              p.source.kind === 'pdf' && p.rotation === 0 && p.skew === 0 ? p.source.index : undefined,
            getImage: async () => {
              const geo = await getGeometry(p);
              const blob = await canvasToBlob(geo.canvas, 'image/jpeg', 0.9);
              return { bytes: new Uint8Array(await blob.arrayBuffer()), format: 'jpeg' as const };
            },
          });
        }
        const blob = await buildSearchablePdfBlob(specs, {
          sourcePdf: pdfBytesRef.current,
          title: `${fileName} (OCR)`,
          languages,
          onProgress: (done, total) =>
            setBusy({
              kind: 'export',
              progress: Math.round(5 + (done / total) * 90),
              message: t('ocrEditor.exportingPage', { page: done, total }),
            }),
        });
        setExported({ blob, filename: `${name}_searchable.pdf` });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message || t('ocrEditor.exportFailed') : t('ocrEditor.exportFailed'));
    } finally {
      setBusy(null);
    }
  };

  // -- labels --------------------------------------------------------------

  const areaLabels: Record<AreaType, string> = {
    text: t('ocrEditor.areaText'),
    table: t('ocrEditor.areaTable'),
    picture: t('ocrEditor.areaPicture'),
  };
  const filterLabels: Record<FilterMode, string> = {
    none: t('ocrEditor.filterNone'),
    grayscale: t('ocrEditor.filterGrayscale'),
    contrast: t('ocrEditor.filterContrast'),
    binarize: t('ocrEditor.filterBinarize'),
  };
  const languageLabel = (lang: OCRLanguage) => {
    const key = `ocr.languages.${lang}`;
    return t.has(key) ? t(key) : OCR_LANGUAGE_NAMES[lang];
  };

  const sectionTitle =
    'text-xs font-bold uppercase tracking-wider text-[hsl(var(--color-muted-foreground))] flex items-center gap-1.5';
  const chip = (active: boolean) =>
    `min-h-[36px] rounded-xl border px-3 py-1.5 text-xs font-semibold transition-colors disabled:opacity-50 ${
      active
        ? 'border-[hsl(var(--color-primary))] bg-[hsl(var(--color-primary))] text-[hsl(var(--color-primary-foreground))]'
        : 'border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] text-[hsl(var(--color-foreground))] hover:bg-[hsl(var(--color-muted))]'
    }`;
  const toolButton =
    'inline-flex min-h-[36px] items-center gap-1.5 rounded-xl border border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] px-3 py-1.5 text-xs font-semibold text-[hsl(var(--color-foreground))] hover:bg-[hsl(var(--color-muted))] disabled:opacity-50';

  const strokeScale = view ? Math.max(1, view.width / 900) : 1;

  // -- render --------------------------------------------------------------

  if (pages.length === 0) {
    return (
      <div className={`space-y-6 ${className}`.trim()}>
        <FileUploader
          accept={ACCEPTED}
          multiple
          maxFiles={100}
          onFilesSelected={handleFilesSelected}
          onError={setError}
          disabled={isBusy}
          label={t('ocrEditor.uploadLabel')}
          description={t('ocrEditor.uploadDescription')}
        />
        {busy && (
          <ProcessingProgress progress={busy.progress} status="processing" message={busy.message} showPercentage={false} />
        )}
        {error && (
          <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">
            {error}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className={`space-y-4 ${className}`.trim()}>
      {/* Document bar */}
      <Card variant="outlined" className="p-3 sm:p-4">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <ScanText className="h-5 w-5 shrink-0 text-[hsl(var(--color-primary))]" />
            <div className="min-w-0">
              <p className="truncate text-sm font-bold text-[hsl(var(--color-foreground))]">{fileName}</p>
              <p className="text-xs text-[hsl(var(--color-muted-foreground))]">
                {t('ocrEditor.documentSummary', {
                  pages: pages.length,
                  recognised: recognisedCount,
                  verified: verifiedCount,
                })}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              className={toolButton}
              disabled={current === 0}
              onClick={() => setCurrent(c => Math.max(0, c - 1))}
              aria-label={t('ocrEditor.previousPage')}
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="min-w-[88px] text-center text-sm font-semibold text-[hsl(var(--color-foreground))]">
              {t('ocrEditor.pageOf', { page: current + 1, total: pages.length })}
            </span>
            <button
              type="button"
              className={toolButton}
              disabled={current >= pages.length - 1}
              onClick={() => setCurrent(c => Math.min(pages.length - 1, c + 1))}
              aria-label={t('ocrEditor.nextPage')}
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
          <Button variant="ghost" size="sm" onClick={() => void resetAll()}>
            <X className="mr-1 h-4 w-4" />
            {t('ocrEditor.closeDocument')}
          </Button>
        </div>

        {pages.length > 1 && (
          <div className="mt-3 flex gap-1.5 overflow-x-auto pb-1">
            {pages.map((p, i) => {
              const state = p.model ? (p.model.verified ? 'verified' : 'recognised') : 'pending';
              return (
                <button
                  key={p.key}
                  type="button"
                  onClick={() => setCurrent(i)}
                  title={
                    state === 'verified'
                      ? t('ocrEditor.statusVerified')
                      : state === 'recognised'
                        ? t('ocrEditor.statusRecognised')
                        : t('ocrEditor.statusPending')
                  }
                  className={`flex h-9 min-w-[40px] shrink-0 items-center justify-center gap-1 rounded-lg border px-2 text-xs font-semibold ${
                    i === current
                      ? 'border-[hsl(var(--color-primary))] ring-2 ring-[hsl(var(--color-primary)/0.3)]'
                      : 'border-[hsl(var(--color-border))]'
                  } ${
                    state === 'verified'
                      ? 'bg-emerald-50 text-emerald-800'
                      : state === 'recognised'
                        ? 'bg-blue-50 text-blue-800'
                        : 'bg-[hsl(var(--color-card))] text-[hsl(var(--color-muted-foreground))]'
                  }`}
                >
                  {i + 1}
                  {state === 'verified' && <Check className="h-3 w-3" />}
                </button>
              );
            })}
          </div>
        )}
      </Card>

      {/* Settings */}
      <Card variant="outlined" className="space-y-4 p-3 sm:p-4">
        <div className="space-y-2">
          <p className={sectionTitle}>
            <Languages className="h-4 w-4" /> {t('ocrEditor.languagesTitle')}
          </p>
          <div className="flex flex-wrap gap-1.5">
            {OCR_LANGUAGES.map(lang => (
              <button
                key={lang}
                type="button"
                disabled={isBusy}
                aria-pressed={languages.includes(lang)}
                onClick={() => toggleLanguage(lang)}
                className={chip(languages.includes(lang))}
              >
                {languageLabel(lang)}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div className="space-y-2">
            <p className={sectionTitle}>
              <SlidersHorizontal className="h-4 w-4" /> {t('ocrEditor.preprocessTitle')}
            </p>
            <div className="flex flex-wrap items-center gap-1.5">
              <button type="button" className={toolButton} disabled={isBusy} onClick={() => rotatePage(-90)}>
                <RotateCcw className="h-4 w-4" /> {t('ocrEditor.rotateLeft')}
              </button>
              <button type="button" className={toolButton} disabled={isBusy} onClick={() => rotatePage(90)}>
                <RotateCw className="h-4 w-4" /> {t('ocrEditor.rotateRight')}
              </button>
              <button type="button" className={toolButton} disabled={isBusy} onClick={() => void autoDeskew()}>
                <Wand2 className="h-4 w-4" /> {t('ocrEditor.autoDeskew')}
              </button>
              {page && page.skew !== 0 && (
                <button
                  type="button"
                  className={toolButton}
                  disabled={isBusy}
                  onClick={() => changeGeometry(page.key, { skew: 0 })}
                >
                  {t('ocrEditor.undoDeskew', { angle: page.skew.toFixed(1) })}
                </button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {(Object.keys(filterLabels) as FilterMode[]).map(mode => (
                <button
                  key={mode}
                  type="button"
                  disabled={isBusy}
                  aria-pressed={page?.filter === mode}
                  onClick={() => setFilter(mode, false)}
                  className={chip(page?.filter === mode)}
                >
                  {filterLabels[mode]}
                </button>
              ))}
              {pages.length > 1 && page && (
                <button
                  type="button"
                  className={toolButton}
                  disabled={isBusy}
                  onClick={() => setFilter(page.filter, true)}
                >
                  {t('ocrEditor.applyFilterToAll')}
                </button>
              )}
            </div>
            {model && (
              <p className="text-xs text-[hsl(var(--color-muted-foreground))]">{t('ocrEditor.geometryWarning')}</p>
            )}
          </div>

          <div className="space-y-2">
            <p className={sectionTitle}>
              <SquareDashed className="h-4 w-4" /> {t('ocrEditor.areasTitle')}
            </p>
            <div className="flex flex-wrap items-center gap-1.5">
              {(Object.keys(areaLabels) as AreaType[]).map(type => (
                <button
                  key={type}
                  type="button"
                  disabled={isBusy}
                  aria-pressed={areaType === type}
                  onClick={() => setAreaType(type)}
                  className={chip(areaType === type)}
                >
                  <span
                    className="mr-1.5 inline-block h-2.5 w-2.5 rounded-sm align-middle"
                    style={{ background: AREA_COLORS[type] }}
                  />
                  {areaLabels[type]}
                </button>
              ))}
              <button
                type="button"
                disabled={isBusy}
                aria-pressed={drawMode}
                onClick={() => setDrawMode(v => !v)}
                className={chip(drawMode)}
              >
                <PenLine className="mr-1 inline h-4 w-4" />
                {drawMode ? t('ocrEditor.drawModeOn') : t('ocrEditor.drawModeOff')}
              </button>
              {page && page.areas.length > 0 && (
                <button
                  type="button"
                  className={toolButton}
                  disabled={isBusy}
                  onClick={() => updatePage(page.key, p => ({ ...p, areas: [] }))}
                >
                  <Eraser className="h-4 w-4" /> {t('ocrEditor.clearAreas', { count: page.areas.length })}
                </button>
              )}
            </div>
            <p className="text-xs text-[hsl(var(--color-muted-foreground))]">
              {model ? t('ocrEditor.areasHintReview') : t('ocrEditor.areasHintBefore')}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-[hsl(var(--color-border))] pt-3">
          <Button variant="primary" size="sm" disabled={isBusy || !page} onClick={recognizeCurrent}>
            <RefreshCw className="mr-1.5 h-4 w-4" />
            {page?.model
              ? confirmRerun
                ? t('ocrEditor.confirmRerun')
                : t('ocrEditor.rerunPage')
              : t('ocrEditor.recognizePage')}
          </Button>
          {pages.length > 1 && (
            <Button
              variant="outline"
              size="sm"
              disabled={isBusy || pendingIndices.length === 0}
              onClick={() => void recognizePages(pendingIndices)}
            >
              {t('ocrEditor.recognizeRemaining', { count: pendingIndices.length })}
            </Button>
          )}
          {page?.model && (
            <button
              type="button"
              className={toolButton}
              disabled={isBusy}
              onClick={() => {
                updatePage(page.key, p => ({ ...p, model: null }));
                clearSelection();
                setExported(null);
              }}
            >
              <Trash2 className="h-4 w-4" /> {t('ocrEditor.clearResults')}
            </button>
          )}
        </div>
      </Card>

      {busy && (
        <ProcessingProgress
          progress={busy.progress}
          status="processing"
          message={busy.message}
          onCancel={busy.kind === 'ocr' ? cancelRun : undefined}
          showPercentage
          showEstimatedTime={false}
        />
      )}
      {error && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-xl border border-blue-200 bg-blue-50 p-3 text-sm text-blue-800">{notice}</div>
      )}

      {/* Review */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Page image */}
        <Card variant="outlined" className="flex flex-col overflow-hidden p-0">
          <div className="flex flex-wrap items-center gap-1.5 border-b border-[hsl(var(--color-border))] px-3 py-2">
            <span className="mr-auto text-xs font-bold uppercase tracking-wider text-[hsl(var(--color-muted-foreground))]">
              {t('ocrEditor.imageTitle')}
            </span>
            <label className="flex items-center gap-1.5 text-xs text-[hsl(var(--color-foreground))]">
              <input
                type="checkbox"
                className="h-4 w-4"
                checked={showAllWords}
                onChange={e => setShowAllWords(e.target.checked)}
              />
              {t('ocrEditor.showWordBoxes')}
            </label>
            <button
              type="button"
              className={toolButton}
              onClick={() => setZoom(z => Math.max(0.5, +(z - 0.25).toFixed(2)))}
              aria-label={t('ocrEditor.zoomOut')}
            >
              <ZoomOut className="h-4 w-4" />
            </button>
            <span className="w-12 text-center text-xs font-semibold text-[hsl(var(--color-foreground))]">
              {Math.round(zoom * 100)}%
            </span>
            <button
              type="button"
              className={toolButton}
              onClick={() => setZoom(z => Math.min(4, +(z + 0.25).toFixed(2)))}
              aria-label={t('ocrEditor.zoomIn')}
            >
              <ZoomIn className="h-4 w-4" />
            </button>
          </div>

          <div className="relative max-h-[75vh] min-h-[320px] overflow-auto bg-slate-100 p-2">
            {view && view.key === page?.key ? (
              <div className="relative mx-auto bg-white shadow-sm" style={{ width: `${zoom * 100}%` }}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={view.url} alt="" draggable={false} className="block h-auto w-full select-none" />
                <svg
                  ref={svgRef}
                  viewBox={`0 0 ${view.width} ${view.height}`}
                  preserveAspectRatio="none"
                  className="absolute inset-0 h-full w-full select-none"
                  style={{
                    touchAction: drawMode ? 'none' : 'auto',
                    cursor: drawMode ? 'crosshair' : 'default',
                    WebkitUserSelect: 'none',
                  }}
                  onPointerDown={handlePointerDown}
                  onPointerMove={handlePointerMove}
                  onPointerUp={handlePointerUp}
                  onPointerCancel={handlePointerCancel}
                >
                  {/* Areas drawn before recognition */}
                  {!model &&
                    page?.areas.map(area => (
                      <rect
                        key={area.id}
                        x={area.bbox.x0}
                        y={area.bbox.y0}
                        width={area.bbox.x1 - area.bbox.x0}
                        height={area.bbox.y1 - area.bbox.y0}
                        fill={AREA_COLORS[area.type]}
                        fillOpacity={0.1}
                        stroke={AREA_COLORS[area.type]}
                        strokeWidth={2.5 * strokeScale}
                        strokeDasharray={`${8 * strokeScale} ${5 * strokeScale}`}
                      />
                    ))}

                  {model?.blocks.map(block => {
                    const color = AREA_COLORS[block.type];
                    const blockSelected = block.id === selBlockId;
                    return (
                      <g key={block.id}>
                        <rect
                          x={block.bbox.x0 - 3 * strokeScale}
                          y={block.bbox.y0 - 3 * strokeScale}
                          width={block.bbox.x1 - block.bbox.x0 + 6 * strokeScale}
                          height={block.bbox.y1 - block.bbox.y0 + 6 * strokeScale}
                          fill={block.type === 'picture' ? color : 'none'}
                          fillOpacity={block.type === 'picture' ? 0.18 : 0}
                          stroke={color}
                          strokeOpacity={blockSelected ? 1 : 0.6}
                          strokeWidth={(blockSelected ? 3 : 1.5) * strokeScale}
                          strokeDasharray={block.type === 'text' ? undefined : `${8 * strokeScale} ${4 * strokeScale}`}
                        />
                        {block.type !== 'picture' &&
                          block.lines.map(line => (
                            <g key={line.id}>
                              {line.id === selLineId && (
                                <rect
                                  x={line.bbox.x0 - 2 * strokeScale}
                                  y={line.bbox.y0 - 2 * strokeScale}
                                  width={line.bbox.x1 - line.bbox.x0 + 4 * strokeScale}
                                  height={line.bbox.y1 - line.bbox.y0 + 4 * strokeScale}
                                  fill="#2563eb"
                                  fillOpacity={0.1}
                                  stroke="#2563eb"
                                  strokeWidth={2 * strokeScale}
                                />
                              )}
                              {line.words.map(word => {
                                const low = word.confidence < threshold;
                                const selected = word.id === selWordId;
                                if (!low && !selected && !showAllWords) return null;
                                return (
                                  <rect
                                    key={word.id}
                                    ref={selected ? selRectRef : undefined}
                                    x={word.bbox.x0}
                                    y={word.bbox.y0}
                                    width={Math.max(1, word.bbox.x1 - word.bbox.x0)}
                                    height={Math.max(1, word.bbox.y1 - word.bbox.y0)}
                                    fill={selected ? '#f59e0b' : low ? '#ef4444' : 'none'}
                                    fillOpacity={selected ? 0.35 : low ? 0.22 : 0}
                                    stroke={selected ? '#b45309' : low ? '#dc2626' : '#2563eb'}
                                    strokeOpacity={selected || low ? 1 : 0.35}
                                    strokeWidth={(selected ? 2.5 : low ? 1.5 : 0.8) * strokeScale}
                                  />
                                );
                              })}
                            </g>
                          ))}
                      </g>
                    );
                  })}

                  {dragRect && (
                    <rect
                      x={Math.min(dragRect.x0, dragRect.x1)}
                      y={Math.min(dragRect.y0, dragRect.y1)}
                      width={Math.abs(dragRect.x1 - dragRect.x0)}
                      height={Math.abs(dragRect.y1 - dragRect.y0)}
                      fill={AREA_COLORS[areaType]}
                      fillOpacity={0.15}
                      stroke={AREA_COLORS[areaType]}
                      strokeWidth={2.5 * strokeScale}
                      strokeDasharray={`${8 * strokeScale} ${5 * strokeScale}`}
                    />
                  )}
                </svg>
              </div>
            ) : (
              <div className="flex h-64 items-center justify-center text-[hsl(var(--color-muted-foreground))]">
                <Loader2 className="h-6 w-6 animate-spin" />
              </div>
            )}
            {viewLoading && view && view.key === page?.key && (
              <div className="pointer-events-none absolute right-3 top-3 rounded-full bg-white/90 p-1.5 shadow">
                <Loader2 className="h-4 w-4 animate-spin text-[hsl(var(--color-primary))]" />
              </div>
            )}
          </div>

          {!model && page && page.areas.length > 0 && (
            <ul className="space-y-1.5 border-t border-[hsl(var(--color-border))] p-3">
              {page.areas.map((area, i) => (
                <li key={area.id} className="flex items-center gap-2 text-xs text-[hsl(var(--color-foreground))]">
                  <span className="h-3 w-3 rounded-sm" style={{ background: AREA_COLORS[area.type] }} />
                  <span className="font-semibold">{t('ocrEditor.areaNumber', { number: i + 1 })}</span>
                  <select
                    value={area.type}
                    disabled={isBusy}
                    aria-label={t('ocrEditor.areaTypeLabel')}
                    onChange={e =>
                      updatePage(page.key, p => ({
                        ...p,
                        areas: p.areas.map(a => (a.id === area.id ? { ...a, type: e.target.value as AreaType } : a)),
                      }))
                    }
                    className="min-h-[32px] rounded-lg border border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] px-2 text-xs"
                  >
                    {(Object.keys(areaLabels) as AreaType[]).map(type => (
                      <option key={type} value={type}>
                        {areaLabels[type]}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={isBusy}
                    className="ml-auto rounded-lg p-1.5 text-red-600 hover:bg-red-50"
                    aria-label={t('ocrEditor.removeArea')}
                    onClick={() => updatePage(page.key, p => ({ ...p, areas: p.areas.filter(a => a.id !== area.id) }))}
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Card>

        {/* Text */}
        <Card variant="outlined" className="flex flex-col overflow-hidden p-0">
          <div className="space-y-2 border-b border-[hsl(var(--color-border))] px-3 py-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="mr-auto text-xs font-bold uppercase tracking-wider text-[hsl(var(--color-muted-foreground))]">
                {t('ocrEditor.textTitle')}
              </span>
              {model && (
                <button
                  type="button"
                  disabled={isBusy}
                  aria-pressed={model.verified}
                  onClick={() => updateModel(page!.key, m => setPageVerified(m, !m.verified))}
                  className={`inline-flex min-h-[36px] items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold ${
                    model.verified
                      ? 'border-emerald-600 bg-emerald-600 text-white'
                      : 'border-emerald-300 bg-emerald-50 text-emerald-800'
                  }`}
                >
                  <CheckCircle2 className="h-4 w-4" />
                  {model.verified ? t('ocrEditor.pageVerified') : t('ocrEditor.markVerified')}
                </button>
              )}
            </div>

            {model && stats && (
              <>
                <p className="text-xs text-[hsl(var(--color-muted-foreground))]">
                  {t('ocrEditor.pageStats', {
                    words: stats.words,
                    confidence: stats.meanConfidence,
                    low: stats.lowConfidence,
                  })}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <label className="flex min-w-[200px] flex-1 items-center gap-2 text-xs text-[hsl(var(--color-foreground))]">
                    <span className="whitespace-nowrap">{t('ocrEditor.thresholdLabel', { value: threshold })}</span>
                    <input
                      type="range"
                      min={0}
                      max={100}
                      step={1}
                      value={threshold}
                      onChange={e => setThreshold(Number(e.target.value))}
                      className="h-6 flex-1 accent-[hsl(var(--color-primary))]"
                    />
                  </label>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      className={toolButton}
                      disabled={isBusy || lowWords.length === 0}
                      onClick={() => goToLowWord(-1)}
                      aria-label={t('ocrEditor.previousLow')}
                    >
                      <SkipBack className="h-4 w-4" />
                    </button>
                    <span className="min-w-[52px] text-center text-xs font-semibold text-[hsl(var(--color-foreground))]">
                      {lowWords.length === 0 ? '0' : `${lowIndex >= 0 ? lowIndex + 1 : '–'} / ${lowWords.length}`}
                    </span>
                    <button
                      type="button"
                      className={`${toolButton} border-amber-400 bg-amber-50 text-amber-900`}
                      disabled={isBusy || lowWords.length === 0}
                      onClick={() => goToLowWord(1)}
                    >
                      {t('ocrEditor.nextLow')} <SkipForward className="h-4 w-4" />
                    </button>
                  </div>
                </div>

                {/* Selected word */}
                <div className="rounded-xl border border-[hsl(var(--color-border))] bg-[hsl(var(--color-muted))] p-2">
                  {selectedWord ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`rounded-md px-1.5 py-0.5 text-[11px] font-bold ${
                          selectedWord.confidence < threshold
                            ? 'bg-amber-200 text-amber-950'
                            : 'bg-emerald-100 text-emerald-800'
                        }`}
                      >
                        {selectedWord.confidence}%
                      </span>
                      <input
                        type="text"
                        value={wordDraft}
                        disabled={isBusy}
                        dir={isRtlText(wordDraft) ? 'rtl' : 'ltr'}
                        aria-label={t('ocrEditor.wordInputLabel')}
                        spellCheck={false}
                        autoCapitalize="off"
                        autoCorrect="off"
                        onChange={e => setWordDraft(e.target.value)}
                        onKeyDown={e => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            applyWordDraft();
                          }
                        }}
                        className="min-h-[36px] min-w-[120px] flex-1 rounded-lg border border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] px-2 text-sm text-[hsl(var(--color-foreground))] outline-none focus:ring-2 focus:ring-[hsl(var(--color-ring))]"
                      />
                      <button type="button" className={toolButton} disabled={isBusy} onClick={applyWordDraft}>
                        <Check className="h-4 w-4" />
                        {wordDraft.trim() === selectedWord.text ? t('ocrEditor.confirmWord') : t('ocrEditor.applyWord')}
                      </button>
                      <button
                        type="button"
                        className={`${toolButton} text-red-600`}
                        disabled={isBusy}
                        onClick={removeSelectedWord}
                        aria-label={t('ocrEditor.deleteWord')}
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  ) : (
                    <p className="text-xs text-[hsl(var(--color-muted-foreground))]">{t('ocrEditor.wordHint')}</p>
                  )}
                </div>
              </>
            )}
          </div>

          <div className="max-h-[75vh] min-h-[320px] flex-1 space-y-3 overflow-auto p-3">
            {!model && (
              <div className="flex h-full min-h-[240px] flex-col items-center justify-center gap-3 text-center">
                <ScanText className="h-10 w-10 text-[hsl(var(--color-muted-foreground))]" />
                <p className="max-w-xs text-sm text-[hsl(var(--color-muted-foreground))]">
                  {t('ocrEditor.notRecognisedYet')}
                </p>
                <Button variant="primary" size="sm" disabled={isBusy} onClick={recognizeCurrent}>
                  {t('ocrEditor.recognizePage')}
                </Button>
              </div>
            )}
            {model && model.blocks.length === 0 && (
              <p className="py-10 text-center text-sm text-[hsl(var(--color-muted-foreground))]">
                {t('ocrEditor.noTextFound')}
              </p>
            )}
            {model?.blocks.map((block, blockIndex) => (
              <div
                key={block.id}
                className={`rounded-xl border bg-[hsl(var(--color-card))] ${
                  block.id === selBlockId ? 'border-[hsl(var(--color-primary))]' : 'border-[hsl(var(--color-border))]'
                }`}
                style={{ borderLeftWidth: 4, borderLeftColor: AREA_COLORS[block.type] }}
              >
                <div className="flex flex-wrap items-center gap-1.5 px-2 py-1.5">
                  <button
                    type="button"
                    className="mr-auto text-xs font-bold text-[hsl(var(--color-foreground))]"
                    onClick={() => {
                      setSelBlockId(block.id);
                      setSelLineId(null);
                      setSelWordId(null);
                    }}
                  >
                    {t('ocrEditor.blockNumber', { number: blockIndex + 1 })}
                  </button>
                  <select
                    value={block.type}
                    disabled={isBusy}
                    aria-label={t('ocrEditor.areaTypeLabel')}
                    onChange={e => updateModel(page!.key, m => setBlockType(m, block.id, e.target.value as AreaType))}
                    className="min-h-[32px] rounded-lg border border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] px-2 text-xs text-[hsl(var(--color-foreground))]"
                  >
                    {(Object.keys(areaLabels) as AreaType[]).map(type => (
                      <option key={type} value={type}>
                        {areaLabels[type]}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="rounded-lg p-1.5 text-[hsl(var(--color-foreground))] hover:bg-[hsl(var(--color-muted))] disabled:opacity-50"
                    disabled={isBusy}
                    title={t('ocrEditor.rerecognizeBlock')}
                    aria-label={t('ocrEditor.rerecognizeBlock')}
                    onClick={() => void recognizeRegionOnPage(block.bbox, block.type)}
                  >
                    <RefreshCw className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    className="rounded-lg p-1.5 text-red-600 hover:bg-red-50 disabled:opacity-50"
                    disabled={isBusy}
                    title={t('ocrEditor.deleteBlock')}
                    aria-label={t('ocrEditor.deleteBlock')}
                    onClick={() => {
                      updateModel(page!.key, m => deleteBlock(m, block.id));
                      clearSelection();
                    }}
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
                {block.type === 'picture' ? (
                  <p className="px-3 pb-2 text-xs text-[hsl(var(--color-muted-foreground))]">
                    {t('ocrEditor.pictureIgnored')}
                  </p>
                ) : (
                  <div className="space-y-0.5 px-1 pb-1.5">
                    {block.lines.map((line, lineIndex) => (
                      <LineEditor
                        key={line.id}
                        line={line}
                        threshold={threshold}
                        selected={line.id === selLineId}
                        selectedWordId={line.id === selLineId ? selWordId : null}
                        disabled={isBusy}
                        ariaLabel={t('ocrEditor.lineInputLabel', { block: blockIndex + 1, line: lineIndex + 1 })}
                        onCommit={handleLineCommit}
                        onFocusLine={handleLineFocus}
                        onSelectWord={handleChipSelect}
                        registerInput={registerInput}
                      />
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </Card>
      </div>

      {/* Export */}
      <Card variant="outlined" className="space-y-3 p-3 sm:p-4">
        <p className={sectionTitle}>
          <FileDown className="h-4 w-4" /> {t('ocrEditor.exportTitle')}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" size="sm" disabled={isBusy || recognisedCount === 0} onClick={() => void runExport('pdf')}>
            <FileDown className="mr-1.5 h-4 w-4" /> {t('ocrEditor.exportPdf')}
          </Button>
          <Button variant="outline" size="sm" disabled={isBusy || recognisedCount === 0} onClick={() => void runExport('docx')}>
            <FileText className="mr-1.5 h-4 w-4" /> {t('ocrEditor.exportDocx')}
          </Button>
          <Button variant="outline" size="sm" disabled={isBusy || recognisedCount === 0} onClick={() => void runExport('txt')}>
            <FileText className="mr-1.5 h-4 w-4" /> {t('ocrEditor.exportTxt')}
          </Button>
          <Button variant="outline" size="sm" disabled={isBusy || tableCount === 0} onClick={() => void runExport('csv')}>
            <Sheet className="mr-1.5 h-4 w-4" /> {t('ocrEditor.exportCsv', { count: tableCount })}
          </Button>
        </div>
        <p className="text-xs text-[hsl(var(--color-muted-foreground))]">
          {recognisedCount === 0
            ? t('ocrEditor.exportNeedsRecognition')
            : recognisedCount < pages.length
              ? t('ocrEditor.exportPartial', { recognised: recognisedCount, pages: pages.length })
              : t('ocrEditor.exportHint')}
        </p>
        {exported && (
          <DownloadButton
            file={exported.blob}
            filename={exported.filename}
            label={t('ocrEditor.downloadFile', { name: exported.filename })}
            variant="primary"
            size="md"
            showFileSize
          />
        )}
      </Card>
    </div>
  );
}

export default OcrEditorTool;

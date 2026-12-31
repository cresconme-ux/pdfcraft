'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import {
  MousePointer2,
  Ruler,
  Spline,
  Pentagon,
  Square,
  Hash,
  Crosshair,
  Undo2,
  Redo2,
  Trash2,
  ZoomIn,
  ZoomOut,
  MoveHorizontal,
  ChevronLeft,
  ChevronRight,
  Check,
  X,
  FileSpreadsheet,
  FileText,
  FileDown,
  Plus,
  Magnet,
  AlertTriangle,
  Delete,
} from 'lucide-react';
import { FileUploader } from '../FileUploader';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { loadPdfjs } from '@/lib/pdf/loader';
import { isTauri, saveBlobFile } from '@/lib/tauri-bridge';
import { sanitizeFilename } from '@/lib/utils/sanitize';
import {
  LENGTH_UNITS,
  SCALE_PRESETS,
  buildRows,
  countNumbers,
  dedupePoints,
  distance,
  findPreset,
  formatLength,
  formatMeasure,
  fromMeters,
  lengthUnitLabel,
  markupOutline,
  measureMarkup,
  scaleForPage,
  scaleFromCalibration,
  scaleFromPreset,
  scaleFromRatio,
  scaleRatio,
  snapOrthogonal,
  takeoffTotals,
  toMeters,
  roundTo,
  METERS_PER_POINT_ON_PAPER,
  type LengthUnit,
  type Markup,
  type MarkupType,
  type MeasureScale,
  type Pt,
  type ScaleSet,
} from '@/lib/pdf/measure/geometry';
import {
  csvBlob,
  exportMarkupsToCsv,
  exportMarkupsToXlsx,
  markupLabelAnchor,
  markupLabelText,
  saveMeasurementsToPdf,
} from '@/lib/pdf/measure/export';

export interface MeasurePdfToolProps {
  className?: string;
}

type Tool = 'select' | 'calibrate' | MarkupType;

interface Draft {
  tool: Tool;
  page: number;
  points: Pt[];
}

interface History {
  past: Markup[][];
  present: Markup[];
  future: Markup[][];
}

interface ToolPreset {
  id: string;
  tool: MarkupType;
  label: string;
  color: string;
  depth?: number;
}

/* Minimal structural types for the parts of pdf.js we use. */
interface PdfViewportLike {
  width: number;
  height: number;
}
interface PdfRenderTaskLike {
  promise: Promise<void>;
  cancel: () => void;
}
interface PdfPageLike {
  getViewport: (o: { scale: number }) => PdfViewportLike;
  render: (o: { canvasContext: CanvasRenderingContext2D; viewport: PdfViewportLike }) => PdfRenderTaskLike;
}
interface PdfDocLike {
  numPages: number;
  getPage: (n: number) => Promise<PdfPageLike>;
  destroy: () => Promise<void>;
}

const COLORS = ['#e11d48', '#2563eb', '#16a34a', '#f59e0b', '#9333ea', '#0891b2', '#ea580c', '#475569'];
const CALIBRATE_COLOR = '#c026d3';
const TOOL_CHEST_KEY = 'pdfcraft:measure:toolchest';
const SESSION_PREFIX = 'pdfcraft:measure:session:';
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 8;
const MAX_CANVAS_PIXELS = 12_000_000;
const MAX_CANVAS_SIDE = 4096;
const DEFAULT_SCALE: MeasureScale = scaleFromRatio(100, 'm', '1:100');

const TOOLS: Array<{ id: Tool; icon: React.ComponentType<{ className?: string }>; key: string; hint: string }> = [
  { id: 'select', icon: MousePointer2, key: 'toolSelect', hint: 'hintSelect' },
  { id: 'calibrate', icon: Crosshair, key: 'toolCalibrate', hint: 'hintCalibrate' },
  { id: 'length', icon: Ruler, key: 'toolLength', hint: 'hintLength' },
  { id: 'polylength', icon: Spline, key: 'toolPolylength', hint: 'hintPolylength' },
  { id: 'area', icon: Pentagon, key: 'toolArea', hint: 'hintArea' },
  { id: 'rect', icon: Square, key: 'toolRect', hint: 'hintRect' },
  { id: 'count', icon: Hash, key: 'toolCount', hint: 'hintCount' },
];

const TYPE_KEYS: Record<MarkupType, string> = {
  length: 'typeLength',
  polylength: 'typePolylength',
  area: 'typeArea',
  rect: 'typeRect',
  count: 'typeCount',
};

const KIND_KEYS = {
  length: 'kindLength',
  area: 'kindArea',
  perimeter: 'kindPerimeter',
  volume: 'kindVolume',
  count: 'kindCount',
} as const;

function newId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function isMarkupTool(tool: Tool): tool is MarkupType {
  return tool !== 'select' && tool !== 'calibrate';
}

function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || !el.tagName) return false;
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable;
}

function readJson<T>(key: string): T | null {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full or unavailable: persistence is best-effort */
  }
}

function isValidScale(s: unknown): s is MeasureScale {
  const v = s as MeasureScale | null;
  return (
    !!v &&
    typeof v.metersPerPoint === 'number' &&
    v.metersPerPoint > 0 &&
    Number.isFinite(v.metersPerPoint) &&
    LENGTH_UNITS.includes(v.unit)
  );
}

function isValidMarkup(m: unknown): m is Markup {
  const v = m as Markup | null;
  return (
    !!v &&
    typeof v.id === 'string' &&
    ['length', 'polylength', 'area', 'rect', 'count'].includes(v.type) &&
    typeof v.page === 'number' &&
    Array.isArray(v.points) &&
    v.points.length > 0 &&
    v.points.every((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y)) &&
    typeof v.label === 'string' &&
    typeof v.color === 'string'
  );
}

async function downloadBlob(blob: Blob, filename: string): Promise<void> {
  const safe = sanitizeFilename(filename, 'measurements');
  if (isTauri()) {
    await saveBlobFile(blob, safe);
    return;
  }
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = safe;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  // Keep the URL alive long enough for native shells that read the blob after the click.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

const inputClass =
  'w-full h-10 px-3 rounded-lg border border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] ' +
  'text-sm text-[hsl(var(--color-foreground))] focus:outline-none focus:ring-2 focus:ring-[hsl(var(--color-ring))]';
const labelClass = 'block text-xs font-medium text-[hsl(var(--color-muted-foreground))] mb-1';
const sectionTitleClass = 'text-sm font-semibold text-[hsl(var(--color-foreground))]';

export function MeasurePdfTool({ className = '' }: MeasurePdfToolProps) {
  const t = useTranslations('common');
  const tm = useCallback((key: string, values?: Record<string, string | number>) => t(`measurePdf.${key}`, values), [t]);

  /* ---------------- document ---------------- */
  const [file, setFile] = useState<File | null>(null);
  const [pdfDoc, setPdfDoc] = useState<PdfDocLike | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [pageNum, setPageNum] = useState(1);
  const [pageSize, setPageSize] = useState<{ w: number; h: number } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [fitMode, setFitMode] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  /* ---------------- measuring ---------------- */
  const [tool, setTool] = useState<Tool>('select');
  const [history, setHistory] = useState<History>({ past: [], present: [], future: [] });
  const markups = history.present;
  const [scales, setScales] = useState<ScaleSet>({ default: DEFAULT_SCALE, pages: {} });
  const [scaleConfirmed, setScaleConfirmed] = useState(false);
  const [pageOnly, setPageOnly] = useState(false);
  const [draft, setDraftState] = useState<Draft | null>(null);
  const [hover, setHover] = useState<Pt | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [ortho, setOrtho] = useState(false);
  const [curLabel, setCurLabel] = useState('');
  const [curColor, setCurColor] = useState(COLORS[0]);
  const [curDepth, setCurDepth] = useState('');
  const [calib, setCalib] = useState<{ a: Pt; b: Pt; page: number } | null>(null);
  const [calibLength, setCalibLength] = useState('');
  const [calibUnit, setCalibUnit] = useState<LengthUnit>('m');
  const [calibError, setCalibError] = useState(false);
  const [presets, setPresets] = useState<ToolPreset[]>([]);
  const [busy, setBusy] = useState<null | 'csv' | 'xlsx' | 'pdf'>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const draftRef = useRef<Draft | null>(null);
  const downRef = useRef<{ x: number; y: number } | null>(null);
  const coalesceRef = useRef<string | null>(null);
  const sessionReadyRef = useRef(false);

  const setDraft = useCallback((d: Draft | null) => {
    draftRef.current = d;
    setDraftState(d);
  }, []);

  const pageScale = useMemo(() => scaleForPage(scales, pageNum), [scales, pageNum]);
  const hasPageOverride = !!scales.pages?.[pageNum];
  const unit = pageScale.unit;
  const depthUnit: LengthUnit = unit === 'ft-in' ? 'ft' : unit;

  /* ---------------- history ---------------- */
  const commit = useCallback((next: Markup[], coalesceKey?: string) => {
    setHistory((h) => {
      if (coalesceKey && coalesceRef.current === coalesceKey && h.past.length > 0) {
        return { past: h.past, present: next, future: [] };
      }
      return { past: [...h.past.slice(-99), h.present], present: next, future: [] };
    });
    coalesceRef.current = coalesceKey ?? null;
  }, []);

  const undo = useCallback(() => {
    coalesceRef.current = null;
    setHistory((h) =>
      h.past.length === 0
        ? h
        : { past: h.past.slice(0, -1), present: h.past[h.past.length - 1], future: [h.present, ...h.future] }
    );
  }, []);

  const redo = useCallback(() => {
    coalesceRef.current = null;
    setHistory((h) =>
      h.future.length === 0
        ? h
        : { past: [...h.past, h.present], present: h.future[0], future: h.future.slice(1) }
    );
  }, []);

  /* ---------------- file loading ---------------- */
  const closeFile = useCallback(() => {
    sessionReadyRef.current = false;
    setFile(null);
    setPdfDoc((d) => {
      d?.destroy().catch(() => undefined);
      return null;
    });
    setNumPages(0);
    setPageNum(1);
    setPageSize(null);
    setHistory({ past: [], present: [], future: [] });
    setScales({ default: DEFAULT_SCALE, pages: {} });
    setScaleConfirmed(false);
    setDraft(null);
    setCalib(null);
    setSelectedId(null);
    setNotice(null);
    setError(null);
    setTool('select');
    setFitMode(true);
  }, [setDraft]);

  const handleFileSelected = useCallback(
    async (files: File[]) => {
      const f = files[0];
      if (!f) return;
      setError(null);
      setNotice(null);
      setLoading(true);
      try {
        const pdfjs = await loadPdfjs();
        const data = new Uint8Array(await f.arrayBuffer());
        const doc = (await pdfjs.getDocument({ data }).promise) as unknown as PdfDocLike;

        // Restore a saved session for this drawing (name + size).
        const saved = readJson<{ markups?: unknown[]; scales?: ScaleSet; scaleConfirmed?: boolean }>(
          `${SESSION_PREFIX}${f.name}:${f.size}`
        );
        let restored: Markup[] = [];
        let restoredScales: ScaleSet = { default: DEFAULT_SCALE, pages: {} };
        let confirmed = false;
        if (saved) {
          restored = (saved.markups ?? []).filter(isValidMarkup).filter((m) => m.page >= 1 && m.page <= doc.numPages);
          if (saved.scales && isValidScale(saved.scales.default)) {
            const pages: Record<number, MeasureScale> = {};
            for (const [k, v] of Object.entries(saved.scales.pages ?? {})) {
              if (isValidScale(v)) pages[Number(k)] = v;
            }
            restoredScales = { default: saved.scales.default, pages };
            confirmed = !!saved.scaleConfirmed;
          }
        }

        setPdfDoc((old) => {
          old?.destroy().catch(() => undefined);
          return doc;
        });
        setFile(f);
        setNumPages(doc.numPages);
        setPageNum(1);
        setPageSize(null);
        setFitMode(true);
        setHistory({ past: [], present: restored, future: [] });
        setScales(restoredScales);
        setScaleConfirmed(confirmed);
        setDraft(null);
        setCalib(null);
        setSelectedId(null);
        setTool('select');
        if (restored.length > 0) setNotice(tm('sessionRestored', { count: restored.length }));
        sessionReadyRef.current = true;
      } catch (e) {
        console.error('Measure tool: failed to open PDF', e);
        setError(tm('loadError'));
      } finally {
        setLoading(false);
      }
    },
    [setDraft, tm]
  );

  const pdfDocRef = useRef<PdfDocLike | null>(null);
  pdfDocRef.current = pdfDoc;
  useEffect(() => {
    return () => {
      pdfDocRef.current?.destroy().catch(() => undefined);
    };
  }, []);

  /* ---------------- persistence ---------------- */
  useEffect(() => {
    const saved = readJson<ToolPreset[]>(TOOL_CHEST_KEY);
    if (Array.isArray(saved)) {
      setPresets(saved.filter((p) => p && typeof p.id === 'string' && typeof p.label === 'string'));
    }
  }, []);

  useEffect(() => {
    if (!file || !sessionReadyRef.current) return;
    writeJson(`${SESSION_PREFIX}${file.name}:${file.size}`, { markups, scales, scaleConfirmed });
  }, [file, markups, scales, scaleConfirmed]);

  /* ---------------- page rendering ---------------- */
  // Read the page size (view points at scale 1) whenever the page changes.
  useEffect(() => {
    if (!pdfDoc) return;
    let cancelled = false;
    pdfDoc
      .getPage(pageNum)
      .then((page) => {
        if (cancelled) return;
        const vp = page.getViewport({ scale: 1 });
        setPageSize({ w: vp.width, h: vp.height });
      })
      .catch(() => {
        if (!cancelled) setError(tm('renderError'));
      });
    return () => {
      cancelled = true;
    };
  }, [pdfDoc, pageNum, tm]);

  const computeFitZoom = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !pageSize) return null;
    const available = el.clientWidth - 16;
    if (available <= 0) return null;
    return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, available / pageSize.w));
  }, [pageSize]);

  useEffect(() => {
    if (!fitMode) return;
    const apply = () => {
      const z = computeFitZoom();
      if (z) setZoom(z);
    };
    apply();
    window.addEventListener('resize', apply);
    return () => window.removeEventListener('resize', apply);
  }, [fitMode, computeFitZoom]);

  useEffect(() => {
    if (!pdfDoc || !pageSize) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    let cancelled = false;
    let task: PdfRenderTaskLike | null = null;
    // Debounce so repeated zoom clicks do not queue many renders.
    const timer = setTimeout(async () => {
      try {
        const page = await pdfDoc.getPage(pageNum);
        if (cancelled) return;
        const dpr = Math.min(window.devicePixelRatio || 1, 3);
        let renderScale = zoom * dpr;
        // Keep the bitmap within limits mobile WebViews can allocate.
        const side = Math.max(pageSize.w, pageSize.h) * renderScale;
        if (side > MAX_CANVAS_SIDE) renderScale *= MAX_CANVAS_SIDE / side;
        const pixels = pageSize.w * pageSize.h * renderScale * renderScale;
        if (pixels > MAX_CANVAS_PIXELS) renderScale *= Math.sqrt(MAX_CANVAS_PIXELS / pixels);
        const viewport = page.getViewport({ scale: renderScale });
        // Render off-screen first so the visible page never flashes blank.
        const buffer = document.createElement('canvas');
        buffer.width = Math.max(1, Math.floor(viewport.width));
        buffer.height = Math.max(1, Math.floor(viewport.height));
        const bctx = buffer.getContext('2d');
        if (!bctx) return;
        bctx.fillStyle = '#ffffff';
        bctx.fillRect(0, 0, buffer.width, buffer.height);
        task = page.render({ canvasContext: bctx, viewport });
        await task.promise;
        if (cancelled) return;
        canvas.width = buffer.width;
        canvas.height = buffer.height;
        canvas.getContext('2d')?.drawImage(buffer, 0, 0);
      } catch (e) {
        const name = (e as { name?: string } | null)?.name;
        if (!cancelled && name !== 'RenderingCancelledException') {
          console.error('Measure tool: render failed', e);
          setError(tm('renderError'));
        }
      }
    }, 60);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      task?.cancel();
    };
  }, [pdfDoc, pageNum, pageSize, zoom, tm]);

  /* ---------------- pointer -> page coordinates ---------------- */
  /**
   * The SVG overlay has viewBox "0 0 pageW pageH" (view points) and is laid
   * out at exactly the CSS size of the page, so the bounding rect gives the
   * mapping directly — independent of zoom, device pixel ratio and scrolling.
   */
  const toPagePoint = useCallback(
    (clientX: number, clientY: number): Pt | null => {
      const svg = svgRef.current;
      if (!svg || !pageSize) return null;
      const rect = svg.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return null;
      const x = ((clientX - rect.left) / rect.width) * pageSize.w;
      const y = ((clientY - rect.top) / rect.height) * pageSize.h;
      return {
        x: Math.min(pageSize.w, Math.max(0, x)),
        y: Math.min(pageSize.h, Math.max(0, y)),
      };
    },
    [pageSize]
  );

  /** CSS pixels -> view points at the current zoom. */
  const px = 1 / zoom;

  const constrain = useCallback(
    (p: Pt, shift: boolean): Pt => {
      const d = draftRef.current;
      if (!d || d.points.length === 0 || !(shift || ortho) || d.tool === 'rect') return p;
      return snapOrthogonal(d.points[d.points.length - 1], p);
    },
    [ortho]
  );

  const effectiveLabel = useCallback(
    (type: MarkupType): string => {
      const typed = curLabel.trim();
      if (typed) return typed;
      if (type === 'count') return tm('defaultLabelCount');
      if (type === 'area' || type === 'rect') return tm('defaultLabelArea');
      return tm('defaultLabelLength');
    },
    [curLabel, tm]
  );

  const addMarkup = useCallback(
    (type: MarkupType, points: Pt[], page: number) => {
      const m: Markup = { id: newId(), type, page, points, label: effectiveLabel(type), color: curColor };
      if (type === 'area' || type === 'rect') {
        const d = parseFloat(curDepth);
        if (Number.isFinite(d) && d > 0) m.depth = toMeters(d, scaleForPage(scales, page).unit);
      }
      commit([...markups, m]);
    },
    [commit, curColor, curDepth, effectiveLabel, markups, scales]
  );

  const finishTwoPoint = useCallback(
    (a: Pt, b: Pt) => {
      const d = draftRef.current;
      setDraft(null);
      setHover(null);
      if (!d || distance(a, b) < 2 * px) return;
      if (d.tool === 'calibrate') {
        setCalib({ a, b, page: d.page });
        setCalibLength('');
        setCalibError(false);
        setCalibUnit(depthUnit);
      } else if (d.tool === 'length') {
        addMarkup('length', [a, b], d.page);
      } else if (d.tool === 'rect') {
        if (Math.abs(a.x - b.x) < px || Math.abs(a.y - b.y) < px) return;
        addMarkup('rect', [a, b], d.page);
      }
    },
    [addMarkup, depthUnit, px, setDraft]
  );

  const finishPoly = useCallback(() => {
    const d = draftRef.current;
    if (!d || (d.tool !== 'polylength' && d.tool !== 'area')) return;
    const pts = dedupePoints(d.points, 3 * px);
    const min = d.tool === 'area' ? 3 : 2;
    if (pts.length < min) return;
    setDraft(null);
    setHover(null);
    addMarkup(d.tool, pts, d.page);
  }, [addMarkup, px, setDraft]);

  const cancelDraft = useCallback(() => {
    setDraft(null);
    setHover(null);
  }, [setDraft]);

  const removeLastPoint = useCallback(() => {
    const d = draftRef.current;
    if (!d) return;
    if (d.points.length <= 1) setDraft(null);
    else setDraft({ ...d, points: d.points.slice(0, -1) });
  }, [setDraft]);

  const handlePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (tool === 'select') {
      setSelectedId(null);
      return;
    }
    const raw = toPagePoint(e.clientX, e.clientY);
    if (!raw) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* not all platforms support capture for every pointer */
    }
    downRef.current = { x: e.clientX, y: e.clientY };
    const p = constrain(raw, e.shiftKey);
    const d = draftRef.current && draftRef.current.page === pageNum && draftRef.current.tool === tool ? draftRef.current : null;
    setSelectedId(null);

    if (tool === 'count') {
      addMarkup('count', [p], pageNum);
      return;
    }
    if (tool === 'length' || tool === 'calibrate' || tool === 'rect') {
      if (!d) {
        setDraft({ tool, page: pageNum, points: [p] });
        setHover(p);
      } else {
        finishTwoPoint(d.points[0], p);
      }
      return;
    }
    // polylength / area
    if (!d) {
      setDraft({ tool, page: pageNum, points: [p] });
      setHover(p);
      return;
    }
    if (tool === 'area' && d.points.length >= 3 && distance(raw, d.points[0]) < 12 * px) {
      finishPoly();
      return;
    }
    setDraft({ ...d, points: [...d.points, p] });
  };

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!draftRef.current || tool === 'select') return;
    const raw = toPagePoint(e.clientX, e.clientY);
    if (raw) setHover(constrain(raw, e.shiftKey));
  };

  const handlePointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    const down = downRef.current;
    downRef.current = null;
    const d = draftRef.current;
    if (!down || !d || d.points.length !== 1) return;
    if (d.tool !== 'length' && d.tool !== 'calibrate' && d.tool !== 'rect') return;
    // A drag (press, move, release) completes two-point tools in one gesture.
    if (Math.hypot(e.clientX - down.x, e.clientY - down.y) < 10) return;
    const raw = toPagePoint(e.clientX, e.clientY);
    if (raw) finishTwoPoint(d.points[0], constrain(raw, e.shiftKey));
  };

  /* ---------------- tool / selection actions ---------------- */
  const chooseTool = useCallback(
    (next: Tool) => {
      // Switching to Select/Pan keeps an unfinished run so it can be continued after panning.
      if (next !== 'select' && draftRef.current && draftRef.current.tool !== next) setDraft(null);
      setHover(null);
      setTool(next);
    },
    [setDraft]
  );

  const deleteSelected = useCallback(() => {
    if (!selectedId) return;
    commit(markups.filter((m) => m.id !== selectedId));
    setSelectedId(null);
  }, [commit, markups, selectedId]);

  const updateSelected = useCallback(
    (patch: Partial<Markup>, field: string) => {
      if (!selectedId) return;
      commit(
        markups.map((m) => (m.id === selectedId ? { ...m, ...patch } : m)),
        `${selectedId}:${field}`
      );
    },
    [commit, markups, selectedId]
  );

  const goToPage = useCallback(
    (n: number) => {
      const clamped = Math.min(Math.max(1, n), Math.max(1, numPages));
      if (clamped === pageNum) return;
      setDraft(null);
      setHover(null);
      setPageNum(clamped);
    },
    [numPages, pageNum, setDraft]
  );

  const zoomBy = useCallback((factor: number) => {
    setFitMode(false);
    setZoom((z) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z * factor)));
  }, []);

  /* ---------------- keyboard ---------------- */
  const keyHandlerRef = useRef<(e: KeyboardEvent) => void>(() => undefined);
  keyHandlerRef.current = (e: KeyboardEvent) => {
    if (!file || isTypingTarget(e.target)) return;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (mod && key === 'z') {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
    } else if (mod && key === 'y') {
      e.preventDefault();
      redo();
    } else if (e.key === 'Enter') {
      if (draftRef.current) {
        e.preventDefault();
        finishPoly();
      }
    } else if (e.key === 'Escape') {
      if (draftRef.current) cancelDraft();
      else if (calib) setCalib(null);
      else setSelectedId(null);
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      if (draftRef.current) {
        e.preventDefault();
        removeLastPoint();
      } else if (selectedId) {
        e.preventDefault();
        deleteSelected();
      }
    }
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keyHandlerRef.current(e);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  /* ---------------- scale actions ---------------- */
  const applyScale = useCallback(
    (s: MeasureScale, thisPageOnly: boolean, page: number) => {
      setScales((prev) => {
        if (thisPageOnly) return { default: prev.default, pages: { ...(prev.pages ?? {}), [page]: s } };
        // A document-wide scale replaces the override of the page being viewed.
        const pages = { ...(prev.pages ?? {}) };
        delete pages[page];
        return { default: s, pages };
      });
      setScaleConfirmed(true);
    },
    []
  );

  const currentPresetId = useMemo(() => {
    const ratio = scaleRatio(pageScale);
    const match = SCALE_PRESETS.find((p) => p.label === pageScale.label && Math.abs(p.ratio - ratio) < 1e-6);
    return match?.id ?? 'custom';
  }, [pageScale]);

  const onPresetChange = (id: string) => {
    const preset = findPreset(id);
    if (!preset) return;
    applyScale(scaleFromPreset(preset), pageOnly || hasPageOverride, pageNum);
  };

  const onUnitChange = (u: LengthUnit) => {
    applyScale({ ...pageScale, unit: u }, pageOnly || hasPageOverride, pageNum);
  };

  const onRatioChange = (value: string) => {
    const ratio = parseFloat(value);
    if (!Number.isFinite(ratio) || ratio <= 0) return;
    applyScale(scaleFromRatio(ratio, pageScale.unit), pageOnly || hasPageOverride, pageNum);
  };

  const removePageOverride = () => {
    setScales((prev) => {
      const pages = { ...(prev.pages ?? {}) };
      delete pages[pageNum];
      return { default: prev.default, pages };
    });
    setPageOnly(false);
  };

  const applyCalibration = () => {
    if (!calib) return;
    const known = parseFloat(calibLength);
    if (!Number.isFinite(known) || known <= 0) {
      setCalibError(true);
      return;
    }
    try {
      const displayUnit: LengthUnit = calibUnit === 'ft' && pageScale.unit === 'ft-in' ? 'ft-in' : calibUnit;
      applyScale(scaleFromCalibration(calib.a, calib.b, known, calibUnit, displayUnit), pageOnly, calib.page);
      setCalib(null);
      setTool('select');
    } catch {
      setCalibError(true);
    }
  };

  /* ---------------- tool chest ---------------- */
  const savePreset = () => {
    const type: MarkupType = isMarkupTool(tool) ? tool : 'length';
    const depth = parseFloat(curDepth);
    const preset: ToolPreset = {
      id: newId(),
      tool: type,
      label: effectiveLabel(type),
      color: curColor,
      ...(Number.isFinite(depth) && depth > 0 ? { depth: toMeters(depth, unit) } : {}),
    };
    const next = [...presets, preset];
    setPresets(next);
    writeJson(TOOL_CHEST_KEY, next);
  };

  const applyPreset = (p: ToolPreset) => {
    chooseTool(p.tool);
    setCurLabel(p.label);
    setCurColor(p.color);
    setCurDepth(p.depth ? String(roundTo(fromMeters(p.depth, unit), 3)) : '');
  };

  const removePreset = (id: string) => {
    const next = presets.filter((p) => p.id !== id);
    setPresets(next);
    writeJson(TOOL_CHEST_KEY, next);
  };

  /* ---------------- exports ---------------- */
  const baseName = useMemo(() => (file ? file.name.replace(/\.pdf$/i, '') : 'drawing'), [file]);

  const runExport = async (kind: 'csv' | 'xlsx' | 'pdf') => {
    if (!file || busy) return;
    setBusy(kind);
    setError(null);
    try {
      if (kind === 'csv') {
        await downloadBlob(csvBlob(exportMarkupsToCsv(markups, scales)), `${baseName}-takeoff.csv`);
      } else if (kind === 'xlsx') {
        await downloadBlob(await exportMarkupsToXlsx(markups, scales), `${baseName}-takeoff.xlsx`);
      } else {
        await downloadBlob(await saveMeasurementsToPdf(file, markups, scales), `${baseName}-measured.pdf`);
      }
    } catch (e) {
      console.error('Measure tool: export failed', e);
      setError(tm('exportError'));
    } finally {
      setBusy(null);
    }
  };

  const clearAll = () => {
    if (markups.length === 0) return;
    if (!window.confirm(tm('clearAllConfirm'))) return;
    commit([]);
    setSelectedId(null);
  };

  /* ---------------- derived data ---------------- */
  const rows = useMemo(() => buildRows(markups, scales), [markups, scales]);
  const totals = useMemo(() => takeoffTotals(markups, scales), [markups, scales]);
  const numbers = useMemo(() => countNumbers(markups), [markups]);
  const pageMarkups = useMemo(() => markups.filter((m) => m.page === pageNum), [markups, pageNum]);
  const selected = useMemo(() => markups.find((m) => m.id === selectedId) ?? null, [markups, selectedId]);
  const selectedScale = selected ? scaleForPage(scales, selected.page) : pageScale;
  const selectedMeasure = selected ? measureMarkup(selected, selectedScale) : null;
  const activeDraft = draft && draft.page === pageNum ? draft : null;
  const canFinish =
    !!activeDraft &&
    ((activeDraft.tool === 'polylength' && activeDraft.points.length >= 2) ||
      (activeDraft.tool === 'area' && activeDraft.points.length >= 3));
  const toolMeta = TOOLS.find((x) => x.id === tool) ?? TOOLS[0];
  const showDepth = tool === 'area' || tool === 'rect';

  /* ---------------- overlay drawing ---------------- */
  const strokeW = 2 * px;
  const fontSize = 12 * px;

  const renderLabel = (text: string, at: Pt, color: string, key: string) => (
    <text
      key={key}
      x={at.x}
      y={at.y}
      fontSize={fontSize}
      fontWeight={700}
      textAnchor="middle"
      dominantBaseline="middle"
      fill={color}
      stroke="#ffffff"
      strokeWidth={3.5 * px}
      strokeLinejoin="round"
      paintOrder="stroke"
      style={{ pointerEvents: 'none', userSelect: 'none' }}
    >
      {text}
    </text>
  );

  const renderMarkup = (m: Markup) => {
    const isSel = m.id === selectedId;
    const selectable = tool === 'select';
    const s = scaleForPage(scales, m.page);
    const onDown = selectable
      ? (e: React.PointerEvent) => {
          e.stopPropagation();
          setSelectedId(m.id);
        }
      : undefined;
    const groupStyle: React.CSSProperties = {
      pointerEvents: selectable ? 'auto' : 'none',
      cursor: selectable ? 'pointer' : undefined,
    };
    const w = isSel ? strokeW * 1.8 : strokeW;

    if (m.type === 'count') {
      const p = m.points[0];
      const r = 10 * px;
      return (
        <g key={m.id} style={groupStyle} onPointerDown={onDown}>
          {isSel && <circle cx={p.x} cy={p.y} r={r + 4 * px} fill="none" stroke={m.color} strokeWidth={2 * px} strokeDasharray={`${4 * px} ${3 * px}`} />}
          <circle cx={p.x} cy={p.y} r={r} fill={m.color} stroke="#ffffff" strokeWidth={1.5 * px} />
          <text
            x={p.x}
            y={p.y}
            fontSize={10 * px}
            fontWeight={700}
            textAnchor="middle"
            dominantBaseline="central"
            fill="#ffffff"
            style={{ pointerEvents: 'none', userSelect: 'none' }}
          >
            {numbers[m.id] ?? 1}
          </text>
        </g>
      );
    }

    const outline = markupOutline(m);
    const pointsAttr = outline.map((p) => `${p.x},${p.y}`).join(' ');
    const closed = m.type === 'area' || m.type === 'rect';
    return (
      <g key={m.id} style={groupStyle} onPointerDown={onDown}>
        {closed ? (
          <>
            <polygon points={pointsAttr} fill={m.color} fillOpacity={isSel ? 0.3 : 0.18} stroke={m.color} strokeWidth={w} strokeLinejoin="round" />
          </>
        ) : (
          <>
            {/* wide transparent stroke = comfortable touch target */}
            <polyline points={pointsAttr} fill="none" stroke="transparent" strokeWidth={22 * px} strokeLinecap="round" />
            <polyline points={pointsAttr} fill="none" stroke={m.color} strokeWidth={w} strokeLinecap="round" strokeLinejoin="round" />
          </>
        )}
        {outline.map((p, i) =>
          isSel || !closed ? (
            <circle
              key={i}
              cx={p.x}
              cy={p.y}
              r={(isSel ? 4.5 : 3) * px}
              fill={isSel ? '#ffffff' : m.color}
              stroke={m.color}
              strokeWidth={1.5 * px}
            />
          ) : null
        )}
        {renderLabel(markupLabelText(m, s), markupLabelAnchor(m), m.color, 'label')}
      </g>
    );
  };

  const renderDraft = () => {
    if (!activeDraft) return null;
    const color = activeDraft.tool === 'calibrate' ? CALIBRATE_COLOR : curColor;
    const pts = activeDraft.points;
    const live = hover && tool === activeDraft.tool ? [...pts, hover] : pts;
    const dash = `${6 * px} ${4 * px}`;
    let shape: React.ReactNode = null;
    let text: string | null = null;
    let anchor: Pt | null = null;

    if (activeDraft.tool === 'rect') {
      if (live.length >= 2) {
        const temp: Markup = { id: 'draft', type: 'rect', page: pageNum, points: [live[0], live[1]], label: '', color };
        const outline = markupOutline(temp);
        shape = <polygon points={outline.map((p) => `${p.x},${p.y}`).join(' ')} fill={color} fillOpacity={0.15} stroke={color} strokeWidth={strokeW} strokeDasharray={dash} />;
        text = formatMeasure(measureMarkup(temp, pageScale), unit);
        anchor = markupLabelAnchor(temp);
      }
    } else if (activeDraft.tool === 'area') {
      if (live.length >= 2) {
        shape = <polygon points={live.map((p) => `${p.x},${p.y}`).join(' ')} fill={color} fillOpacity={0.15} stroke={color} strokeWidth={strokeW} strokeDasharray={dash} strokeLinejoin="round" />;
        if (live.length >= 3) {
          const temp: Markup = { id: 'draft', type: 'area', page: pageNum, points: live, label: '', color };
          text = formatMeasure(measureMarkup(temp, pageScale), unit);
          anchor = markupLabelAnchor(temp);
        }
      }
    } else if (live.length >= 2) {
      shape = <polyline points={live.map((p) => `${p.x},${p.y}`).join(' ')} fill="none" stroke={color} strokeWidth={strokeW} strokeDasharray={dash} strokeLinecap="round" strokeLinejoin="round" />;
      const temp: Markup = { id: 'draft', type: 'polylength', page: pageNum, points: live, label: '', color };
      text =
        activeDraft.tool === 'calibrate'
          ? formatLength(distance(live[0], live[1]) * METERS_PER_POINT_ON_PAPER, 'mm')
          : formatMeasure(measureMarkup(temp, pageScale), unit);
      const last = live[live.length - 1];
      anchor = { x: last.x, y: last.y - 16 * px };
    }

    return (
      <g style={{ pointerEvents: 'none' }}>
        {shape}
        {pts.map((p, i) => (
          <circle key={i} cx={p.x} cy={p.y} r={(i === 0 && activeDraft.tool === 'area' ? 6 : 4) * px} fill="#ffffff" stroke={color} strokeWidth={2 * px} />
        ))}
        {text && anchor && renderLabel(text, anchor, color, 'draft-label')}
      </g>
    );
  };

  const renderCalibration = () => {
    if (!calib || calib.page !== pageNum) return null;
    return (
      <g style={{ pointerEvents: 'none' }}>
        <line x1={calib.a.x} y1={calib.a.y} x2={calib.b.x} y2={calib.b.y} stroke={CALIBRATE_COLOR} strokeWidth={strokeW} strokeDasharray={`${6 * px} ${4 * px}`} />
        {[calib.a, calib.b].map((p, i) => (
          <circle key={i} cx={p.x} cy={p.y} r={5 * px} fill="#ffffff" stroke={CALIBRATE_COLOR} strokeWidth={2 * px} />
        ))}
      </g>
    );
  };

  /* ---------------- render ---------------- */
  if (!file) {
    return (
      <div className={`space-y-4 ${className}`.trim()}>
        <FileUploader
          accept={['application/pdf']}
          multiple={false}
          onFilesSelected={handleFileSelected}
          onError={setError}
          disabled={loading}
          label={tm('uploadLabel')}
          description={tm('uploadDescription')}
        />
        {loading && <p className="text-sm text-[hsl(var(--color-muted-foreground))]">{tm('loading')}</p>}
        {error && (
          <div role="alert" className="p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm">
            {error}
          </div>
        )}
      </div>
    );
  }

  const toolButtonClass = (active: boolean) =>
    `inline-flex items-center gap-1.5 h-10 px-3 rounded-lg border text-sm font-medium transition-colors select-none ` +
    (active
      ? 'bg-[hsl(var(--color-primary))] text-[hsl(var(--color-primary-foreground))] border-[hsl(var(--color-primary))]'
      : 'bg-[hsl(var(--color-card))] text-[hsl(var(--color-foreground))] border-[hsl(var(--color-border))] hover:bg-[hsl(var(--color-muted))]');
  const iconButtonClass =
    'inline-flex items-center justify-center h-10 min-w-10 px-2 rounded-lg border border-[hsl(var(--color-border))] ' +
    'bg-[hsl(var(--color-card))] text-[hsl(var(--color-foreground))] hover:bg-[hsl(var(--color-muted))] ' +
    'disabled:opacity-40 disabled:pointer-events-none';

  return (
    <div className={`space-y-4 ${className}`.trim()}>
      {error && (
        <div role="alert" className="p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm flex items-start justify-between gap-3">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} aria-label={tm('cancel')}>
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
      {notice && (
        <div className="p-3 rounded-lg bg-blue-50 border border-blue-200 text-blue-800 text-sm flex items-start justify-between gap-3">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} aria-label={tm('cancel')}>
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
      {!scaleConfirmed && (
        <div className="p-3 rounded-lg bg-amber-50 border border-amber-300 text-amber-900 text-sm flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{tm('scaleUnverified')}</span>
        </div>
      )}

      {/* Toolbar */}
      <Card variant="outlined" className="p-3 space-y-3">
        <div className="flex flex-wrap items-center gap-2" role="toolbar" aria-label={tm('listTitle')}>
          {TOOLS.map(({ id, icon: Icon, key }) => (
            <button key={id} type="button" className={toolButtonClass(tool === id)} aria-pressed={tool === id} onClick={() => chooseTool(id)}>
              <Icon className="w-4 h-4" />
              <span>{tm(key)}</span>
            </button>
          ))}
          <span className="mx-1 h-6 w-px bg-[hsl(var(--color-border))]" aria-hidden />
          <button type="button" className={toolButtonClass(ortho)} aria-pressed={ortho} onClick={() => setOrtho((v) => !v)} title={tm('orthoSnapHint')}>
            <Magnet className="w-4 h-4" />
            <span>{tm('orthoSnap')}</span>
          </button>
          <button type="button" className={iconButtonClass} onClick={undo} disabled={history.past.length === 0} aria-label={tm('undo')} title={tm('undo')}>
            <Undo2 className="w-4 h-4" />
          </button>
          <button type="button" className={iconButtonClass} onClick={redo} disabled={history.future.length === 0} aria-label={tm('redo')} title={tm('redo')}>
            <Redo2 className="w-4 h-4" />
          </button>
          <button type="button" className={iconButtonClass} onClick={deleteSelected} disabled={!selectedId} aria-label={tm('delete')} title={tm('delete')}>
            <Trash2 className="w-4 h-4" />
          </button>
          <div className="ml-auto">
            <Button variant="ghost" size="sm" onClick={closeFile}>
              {tm('closeFile')}
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={iconButtonClass} onClick={() => goToPage(pageNum - 1)} disabled={pageNum <= 1} aria-label={tm('prevPage')}>
            <ChevronLeft className="w-4 h-4" />
          </button>
          <span className="text-sm text-[hsl(var(--color-foreground))] tabular-nums">{tm('pageOf', { page: pageNum, total: numPages })}</span>
          <button type="button" className={iconButtonClass} onClick={() => goToPage(pageNum + 1)} disabled={pageNum >= numPages} aria-label={tm('nextPage')}>
            <ChevronRight className="w-4 h-4" />
          </button>
          <span className="mx-1 h-6 w-px bg-[hsl(var(--color-border))]" aria-hidden />
          <button type="button" className={iconButtonClass} onClick={() => zoomBy(1 / 1.25)} aria-label={tm('zoomOut')} title={tm('zoomOut')}>
            <ZoomOut className="w-4 h-4" />
          </button>
          <span className="text-sm w-14 text-center tabular-nums text-[hsl(var(--color-foreground))]">{Math.round(zoom * 100)}%</span>
          <button type="button" className={iconButtonClass} onClick={() => zoomBy(1.25)} aria-label={tm('zoomIn')} title={tm('zoomIn')}>
            <ZoomIn className="w-4 h-4" />
          </button>
          <button type="button" className={toolButtonClass(fitMode)} aria-pressed={fitMode} onClick={() => setFitMode(true)}>
            <MoveHorizontal className="w-4 h-4" />
            <span>{tm('fitWidth')}</span>
          </button>
          <span className="text-xs text-[hsl(var(--color-muted-foreground))] basis-full sm:basis-auto sm:ml-2">{tm(toolMeta.hint)}</span>
        </div>

        {/* Always present while a drawing tool is active, so the drawing does not jump under the pointer when the first point is placed. */}
        {tool !== 'select' && tool !== 'count' && (
          <div className="flex flex-wrap items-center gap-2">
            {(tool === 'polylength' || tool === 'area') && (
              <Button variant="primary" size="sm" onClick={finishPoly} disabled={!activeDraft || !canFinish}>
                <Check className="w-4 h-4 mr-1" />
                {tm('finish')}
              </Button>
            )}
            <Button variant="outline" size="sm" onClick={removeLastPoint} disabled={!activeDraft}>
              <Delete className="w-4 h-4 mr-1" />
              {tm('removeLastPoint')}
            </Button>
            <Button variant="ghost" size="sm" onClick={cancelDraft} disabled={!activeDraft}>
              {tm('cancel')}
            </Button>
          </div>
        )}
      </Card>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Drawing */}
        <div className="lg:col-span-8">
          <div
            ref={scrollRef}
            className="relative overflow-auto rounded-xl border border-[hsl(var(--color-border))] bg-zinc-200/70 p-2"
            style={{ maxHeight: '78vh', minHeight: 320 }}
          >
            {pageSize ? (
              <div
                className="relative mx-auto bg-white shadow-md"
                style={{ width: pageSize.w * zoom, height: pageSize.h * zoom }}
              >
                <canvas ref={canvasRef} className="absolute inset-0 block" style={{ width: '100%', height: '100%' }} />
                <svg
                  ref={svgRef}
                  className="absolute inset-0"
                  width="100%"
                  height="100%"
                  viewBox={`0 0 ${pageSize.w} ${pageSize.h}`}
                  preserveAspectRatio="none"
                  style={{
                    touchAction: tool === 'select' ? 'auto' : 'none',
                    cursor: tool === 'select' ? 'default' : 'crosshair',
                    userSelect: 'none',
                    WebkitUserSelect: 'none',
                  }}
                  onPointerDown={handlePointerDown}
                  onPointerMove={handlePointerMove}
                  onPointerUp={handlePointerUp}
                  onPointerCancel={() => {
                    downRef.current = null;
                  }}
                  onDoubleClick={() => finishPoly()}
                  onContextMenu={(e) => e.preventDefault()}
                >
                  {pageMarkups.map(renderMarkup)}
                  {renderCalibration()}
                  {renderDraft()}
                </svg>
              </div>
            ) : (
              <p className="p-6 text-sm text-[hsl(var(--color-muted-foreground))]">{tm('loading')}</p>
            )}
          </div>
        </div>

        {/* Side panel */}
        <div className="lg:col-span-4 space-y-4">
          {/* Scale */}
          <Card variant="outlined" className="p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className={sectionTitleClass}>{tm('scaleTitle')}</h3>
              <span className="text-xs px-2 py-1 rounded-md bg-[hsl(var(--color-muted))] text-[hsl(var(--color-foreground))]">
                {tm('scaleCurrent', { scale: `${pageScale.label} · ${lengthUnitLabel(unit)}` })}
              </span>
            </div>

            {calib ? (
              <div className="space-y-3 p-3 rounded-lg border border-fuchsia-200 bg-fuchsia-50">
                <p className="text-sm font-medium text-fuchsia-900">{tm('calibrateTitle')}</p>
                <p className="text-xs text-fuchsia-900">
                  {tm('calibratePicked', {
                    length: formatLength(distance(calib.a, calib.b) * METERS_PER_POINT_ON_PAPER, 'mm', 1),
                  })}
                </p>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className={labelClass} htmlFor="measure-calib-length">
                      {tm('calibrateKnownLength')}
                    </label>
                    <input
                      id="measure-calib-length"
                      type="number"
                      inputMode="decimal"
                      min="0"
                      step="any"
                      autoFocus
                      className={inputClass}
                      value={calibLength}
                      onChange={(e) => {
                        setCalibLength(e.target.value);
                        setCalibError(false);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') applyCalibration();
                      }}
                    />
                  </div>
                  <div>
                    <label className={labelClass} htmlFor="measure-calib-unit">
                      {tm('scaleUnits')}
                    </label>
                    <select id="measure-calib-unit" className={inputClass} value={calibUnit} onChange={(e) => setCalibUnit(e.target.value as LengthUnit)}>
                      {(['mm', 'cm', 'm', 'in', 'ft'] as LengthUnit[]).map((u) => (
                        <option key={u} value={u}>
                          {u}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                {calibError && <p className="text-xs text-red-700">{tm('calibrateInvalid')}</p>}
                <label className="flex items-center gap-2 text-sm text-[hsl(var(--color-foreground))]">
                  <input type="checkbox" className="w-4 h-4" checked={pageOnly} onChange={(e) => setPageOnly(e.target.checked)} />
                  {tm('scalePageOnly')}
                </label>
                <div className="flex gap-2">
                  <Button variant="primary" size="sm" onClick={applyCalibration}>
                    {tm('calibrateApply')}
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setCalib(null)}>
                    {tm('cancel')}
                  </Button>
                </div>
              </div>
            ) : (
              <>
                <div>
                  <label className={labelClass} htmlFor="measure-preset">
                    {tm('scalePreset')}
                  </label>
                  <select id="measure-preset" className={inputClass} value={currentPresetId} onChange={(e) => onPresetChange(e.target.value)}>
                    <option value="custom" disabled>
                      {tm('scaleCustom')}
                    </option>
                    <optgroup label={tm('scaleGroupMetric')}>
                      {SCALE_PRESETS.filter((p) => p.system === 'metric').map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label}
                        </option>
                      ))}
                    </optgroup>
                    <optgroup label={tm('scaleGroupArchitectural')}>
                      {SCALE_PRESETS.filter((p) => p.system === 'architectural').map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label}
                        </option>
                      ))}
                    </optgroup>
                    <optgroup label={tm('scaleGroupEngineering')}>
                      {SCALE_PRESETS.filter((p) => p.system === 'engineering').map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label}
                        </option>
                      ))}
                    </optgroup>
                  </select>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className={labelClass} htmlFor="measure-ratio">
                      {tm('scaleRatio')}
                    </label>
                    <input
                      id="measure-ratio"
                      key={`${pageNum}:${pageScale.metersPerPoint}`}
                      type="number"
                      inputMode="decimal"
                      min="0"
                      step="any"
                      className={inputClass}
                      defaultValue={roundTo(scaleRatio(pageScale), 3)}
                      onBlur={(e) => onRatioChange(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                      }}
                    />
                  </div>
                  <div>
                    <label className={labelClass} htmlFor="measure-unit">
                      {tm('scaleUnits')}
                    </label>
                    <select id="measure-unit" className={inputClass} value={unit} onChange={(e) => onUnitChange(e.target.value as LengthUnit)}>
                      {LENGTH_UNITS.map((u) => (
                        <option key={u} value={u}>
                          {tm(`unit_${u}`)}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                <label className="flex items-center gap-2 text-sm text-[hsl(var(--color-foreground))]">
                  <input type="checkbox" className="w-4 h-4" checked={pageOnly || hasPageOverride} disabled={hasPageOverride} onChange={(e) => setPageOnly(e.target.checked)} />
                  {tm('scalePageOnly')}
                </label>
                {hasPageOverride && (
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[hsl(var(--color-muted-foreground))]">
                    <span>{tm('scalePageOverride', { page: pageNum })}</span>
                    <Button variant="outline" size="sm" onClick={removePageOverride}>
                      {tm('scaleUseDocument')}
                    </Button>
                  </div>
                )}
                <Button variant="outline" size="sm" onClick={() => chooseTool('calibrate')}>
                  <Crosshair className="w-4 h-4 mr-1" />
                  {tm('toolCalibrate')}
                </Button>
              </>
            )}
          </Card>

          {/* Next measurement + tool chest */}
          <Card variant="outlined" className="p-4 space-y-3">
            <h3 className={sectionTitleClass}>{tm('settingsTitle')}</h3>
            <div>
              <label className={labelClass} htmlFor="measure-label">
                {tm('label')}
              </label>
              <input
                id="measure-label"
                type="text"
                className={inputClass}
                placeholder={tm('labelPlaceholder')}
                value={curLabel}
                maxLength={80}
                onChange={(e) => setCurLabel(e.target.value)}
              />
            </div>
            <div>
              <span className={labelClass}>{tm('colour')}</span>
              <div className="flex flex-wrap items-center gap-2">
                {COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    aria-label={c}
                    aria-pressed={curColor === c}
                    onClick={() => setCurColor(c)}
                    className={`w-8 h-8 rounded-full border-2 ${curColor === c ? 'border-[hsl(var(--color-foreground))] scale-110' : 'border-white'} shadow-sm transition-transform`}
                    style={{ backgroundColor: c }}
                  />
                ))}
                <input type="color" aria-label={tm('colour')} value={curColor} onChange={(e) => setCurColor(e.target.value)} className="w-9 h-9 p-0 border border-[hsl(var(--color-border))] rounded-md bg-transparent" />
              </div>
            </div>
            {showDepth && (
              <div>
                <label className={labelClass} htmlFor="measure-depth">
                  {tm('depth', { unit: lengthUnitLabel(depthUnit) })}
                </label>
                <input
                  id="measure-depth"
                  type="number"
                  inputMode="decimal"
                  min="0"
                  step="any"
                  className={inputClass}
                  value={curDepth}
                  onChange={(e) => setCurDepth(e.target.value)}
                />
                <p className="mt-1 text-xs text-[hsl(var(--color-muted-foreground))]">{tm('depthHint')}</p>
              </div>
            )}

            <div className="pt-2 border-t border-[hsl(var(--color-border))] space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h4 className={sectionTitleClass}>{tm('toolChestTitle')}</h4>
                <Button variant="outline" size="sm" onClick={savePreset}>
                  <Plus className="w-4 h-4 mr-1" />
                  {tm('toolChestSave')}
                </Button>
              </div>
              {presets.length === 0 ? (
                <p className="text-xs text-[hsl(var(--color-muted-foreground))]">{tm('toolChestEmpty')}</p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {presets.map((p) => {
                    const Icon = TOOLS.find((x) => x.id === p.tool)?.icon ?? Ruler;
                    return (
                      <span key={p.id} className="inline-flex items-stretch rounded-lg border border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] overflow-hidden">
                        <button type="button" onClick={() => applyPreset(p)} className="inline-flex items-center gap-1.5 h-9 pl-2 pr-2 text-sm text-[hsl(var(--color-foreground))] hover:bg-[hsl(var(--color-muted))]">
                          <span className="w-3 h-3 rounded-full" style={{ backgroundColor: p.color }} />
                          <Icon className="w-3.5 h-3.5" />
                          <span className="max-w-[9rem] truncate">{p.label}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => removePreset(p.id)}
                          aria-label={tm('toolChestRemove', { name: p.label })}
                          className="px-2 border-l border-[hsl(var(--color-border))] text-[hsl(var(--color-muted-foreground))] hover:bg-[hsl(var(--color-muted))]"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </span>
                    );
                  })}
                </div>
              )}
            </div>
          </Card>

          {/* Selected markup */}
          <Card variant="outlined" className="p-4 space-y-3">
            <h3 className={sectionTitleClass}>{tm('selectedTitle')}</h3>
            {!selected || !selectedMeasure ? (
              <p className="text-xs text-[hsl(var(--color-muted-foreground))]">{tm('selectedNone')}</p>
            ) : (
              <>
                <p className="text-sm text-[hsl(var(--color-foreground))]">
                  <span className="font-medium">{tm(TYPE_KEYS[selected.type])}</span>
                  {' · '}
                  <span className="tabular-nums">{formatMeasure(selectedMeasure, selectedScale.unit)}</span>
                </p>
                {selectedMeasure.perimeter !== undefined && (
                  <p className="text-xs text-[hsl(var(--color-muted-foreground))]">
                    {tm('perimeter')}: {formatLength(selectedMeasure.perimeter, selectedScale.unit)}
                  </p>
                )}
                <div>
                  <label className={labelClass} htmlFor="measure-sel-label">
                    {tm('label')}
                  </label>
                  <input
                    id="measure-sel-label"
                    type="text"
                    className={inputClass}
                    value={selected.label}
                    maxLength={80}
                    onChange={(e) => updateSelected({ label: e.target.value }, 'label')}
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {COLORS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      aria-label={c}
                      aria-pressed={selected.color === c}
                      onClick={() => updateSelected({ color: c }, 'color')}
                      className={`w-7 h-7 rounded-full border-2 ${selected.color === c ? 'border-[hsl(var(--color-foreground))]' : 'border-white'} shadow-sm`}
                      style={{ backgroundColor: c }}
                    />
                  ))}
                </div>
                {(selected.type === 'area' || selected.type === 'rect') && (
                  <div>
                    <label className={labelClass} htmlFor="measure-sel-depth">
                      {tm('depth', { unit: lengthUnitLabel(selectedScale.unit) })}
                    </label>
                    <input
                      id="measure-sel-depth"
                      key={selected.id}
                      type="number"
                      inputMode="decimal"
                      min="0"
                      step="any"
                      className={inputClass}
                      defaultValue={selected.depth ? roundTo(fromMeters(selected.depth, selectedScale.unit), 4) : ''}
                      onChange={(e) => {
                        const d = parseFloat(e.target.value);
                        updateSelected(
                          { depth: Number.isFinite(d) && d > 0 ? toMeters(d, selectedScale.unit) : undefined },
                          'depth'
                        );
                      }}
                    />
                  </div>
                )}
                <Button variant="outline" size="sm" onClick={deleteSelected}>
                  <Trash2 className="w-4 h-4 mr-1" />
                  {tm('delete')}
                </Button>
              </>
            )}
          </Card>
        </div>
      </div>

      {/* Markups list */}
      <Card variant="outlined" className="p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className={sectionTitleClass}>
            {tm('listTitle')} ({markups.length})
          </h3>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={() => runExport('csv')} disabled={markups.length === 0 || !!busy} loading={busy === 'csv'}>
              <FileText className="w-4 h-4 mr-1" />
              {tm('exportCsv')}
            </Button>
            <Button variant="outline" size="sm" onClick={() => runExport('xlsx')} disabled={markups.length === 0 || !!busy} loading={busy === 'xlsx'}>
              <FileSpreadsheet className="w-4 h-4 mr-1" />
              {tm('exportExcel')}
            </Button>
            <Button variant="primary" size="sm" onClick={() => runExport('pdf')} disabled={markups.length === 0 || !!busy} loading={busy === 'pdf'}>
              <FileDown className="w-4 h-4 mr-1" />
              {busy === 'pdf' ? tm('saving') : tm('savePdf')}
            </Button>
            <Button variant="ghost" size="sm" onClick={clearAll} disabled={markups.length === 0}>
              {tm('clearAll')}
            </Button>
          </div>
        </div>

        {rows.length === 0 ? (
          <p className="text-sm text-[hsl(var(--color-muted-foreground))]">{tm('listEmpty')}</p>
        ) : (
          <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
            <div className="xl:col-span-2 overflow-auto max-h-96 rounded-lg border border-[hsl(var(--color-border))]">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-[hsl(var(--color-muted))] text-[hsl(var(--color-foreground))]">
                  <tr>
                    <th className="px-3 py-2 text-left font-semibold">{tm('colNumber')}</th>
                    <th className="px-3 py-2 text-left font-semibold">{tm('colPage')}</th>
                    <th className="px-3 py-2 text-left font-semibold">{tm('colType')}</th>
                    <th className="px-3 py-2 text-left font-semibold">{tm('colLabel')}</th>
                    <th className="px-3 py-2 text-right font-semibold">{tm('colQuantity')}</th>
                    <th className="px-3 py-2 text-left font-semibold">{tm('colUnit')}</th>
                    <th className="px-2 py-2" />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => {
                    const isSel = r.id === selectedId;
                    return (
                      <tr
                        key={r.id}
                        onClick={() => {
                          setSelectedId(r.id);
                          goToPage(r.page);
                        }}
                        className={`cursor-pointer border-t border-[hsl(var(--color-border))] ${
                          isSel ? 'bg-blue-50' : 'bg-[hsl(var(--color-card))] hover:bg-[hsl(var(--color-muted))]'
                        }`}
                      >
                        <td className="px-3 py-2 tabular-nums text-[hsl(var(--color-muted-foreground))]">{r.index}</td>
                        <td className="px-3 py-2 tabular-nums">{r.page}</td>
                        <td className="px-3 py-2 whitespace-nowrap">{tm(TYPE_KEYS[r.type])}</td>
                        <td className="px-3 py-2">
                          <span className="inline-flex items-center gap-2">
                            <span className="w-3 h-3 rounded-full shrink-0" style={{ backgroundColor: r.color }} />
                            <span className="break-words">{r.label}</span>
                          </span>
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">
                          {r.type === 'count' ? r.quantity : r.unit === 'ft' && scaleForPage(scales, r.page).unit === 'ft-in' ? r.quantityText : r.quantity.toFixed(2)}
                          {r.volume !== undefined && (
                            <span className="block text-xs text-[hsl(var(--color-muted-foreground))]">
                              {tm('volume')}: {r.volume.toFixed(2)} {r.volumeUnit}
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap">{r.unit}</td>
                        <td className="px-2 py-2 text-right">
                          <button
                            type="button"
                            aria-label={tm('delete')}
                            className="p-1.5 rounded-md text-[hsl(var(--color-muted-foreground))] hover:bg-red-50 hover:text-red-600"
                            onClick={(e) => {
                              e.stopPropagation();
                              commit(markups.filter((m) => m.id !== r.id));
                              if (selectedId === r.id) setSelectedId(null);
                            }}
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="overflow-auto max-h-96 rounded-lg border border-[hsl(var(--color-border))]">
              <table className="w-full text-sm">
                <caption className="px-3 py-2 text-left font-semibold bg-[hsl(var(--color-muted))] text-[hsl(var(--color-foreground))]">
                  {tm('totalsTitle')}
                </caption>
                <thead className="text-[hsl(var(--color-muted-foreground))]">
                  <tr>
                    <th className="px-3 py-2 text-left font-medium">{tm('colLabel')}</th>
                    <th className="px-3 py-2 text-left font-medium">{tm('colMeasure')}</th>
                    <th className="px-3 py-2 text-right font-medium">{tm('colQuantity')}</th>
                  </tr>
                </thead>
                <tbody>
                  {totals.map((row, i) => (
                    <tr key={`${row.label}:${row.kind}`} className="border-t border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))]">
                      <td className="px-3 py-2 break-words font-medium">
                        {i === 0 || totals[i - 1].label !== row.label ? row.label : ''}
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">{tm(KIND_KEYS[row.kind])}</td>
                      <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">
                        {row.kind === 'count' ? `${row.quantity} ${row.unit}` : row.quantityText}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}

export default MeasurePdfTool;

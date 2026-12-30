'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Camera,
  Check,
  Crop,
  FileArchive,
  FileText,
  Flashlight,
  FlashlightOff,
  ImagePlus,
  Maximize,
  RefreshCw,
  RotateCcw,
  RotateCw,
  ScanLine,
  SwitchCamera,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import { FileUploader } from '../FileUploader';
import { ProcessingProgress, ProcessingStatus } from '../ProcessingProgress';
import { DownloadButton } from '../DownloadButton';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ocrPDF, OCR_LANGUAGES, OCR_LANGUAGE_NAMES, type OCRLanguage } from '@/lib/pdf/processors/ocr';
import { detectDocumentQuad } from '@/lib/scan/detect';
import {
  clampQuad,
  fullImageQuad,
  isConvexQuad,
  quadOutputSize,
  scaleQuad,
  type Point,
  type Quad,
} from '@/lib/scan/geometry';
import { applySettings, cloneImage, SCAN_FILTERS, type ScanFilter } from '@/lib/scan/filters';
import {
  blobToCanvas,
  canvasToBlob,
  canvasToRaster,
  canvasToSmallRaster,
  downscaleRaster,
  drawableToCanvas,
  paintRaster,
  rasterToCanvas,
  reencodeJpeg,
  warpPerspective,
  yieldToUi,
  type RasterImage,
} from '@/lib/scan/warp';
import {
  buildJpgZip,
  buildScanPdf,
  sanitizeBaseName,
  SCAN_PAGE_SIZE_ORDER,
  targetPixelSize,
  type ScanPageSize,
} from '@/lib/scan/pdf';

export interface ScanToPdfToolProps {
  className?: string;
}

type View = 'home' | 'camera' | 'adjust' | 'filter';
type CameraError = 'denied' | 'notFound' | 'unsupported' | 'failed';

interface ScanPage {
  id: string;
  /** Uncropped source photo (JPEG) kept so the page can be re-edited */
  original: Blob;
  /** Cropped + filtered page (JPEG) */
  result: Blob;
  thumbUrl: string;
  width: number;
  height: number;
  /** Crop corners in source pixel coordinates */
  quad: Quad;
  filter: ScanFilter;
  rotation: number;
  brightness: number;
  contrast: number;
}

interface EditSession {
  src: HTMLCanvasElement;
  /** Page being re-edited, if any */
  pageId: string | null;
  /** Index to replace when retaking a page */
  replaceIndex: number | null;
}

interface PageSettings {
  filter: ScanFilter;
  rotation: number;
  brightness: number;
  contrast: number;
}

/** Longest side kept for a source photo (bounds memory on phones) */
const MAX_SOURCE_SIDE = 3508;
const DETECT_SIDE = 360;
const DISPLAY_SIDE = 1400;
const PREVIEW_SIDE = 1100;
const THUMB_SIDE = 360;
const LOUPE_PX = 192;
const LOUPE_ZOOM = 2.5;

const MARGINS = { none: 0, small: 18, normal: 36 } as const;
type MarginKey = keyof typeof MARGINS;
const DPI_OPTIONS = [100, 150, 200, 300] as const;

const FILTER_LABEL_KEYS: Record<ScanFilter, string> = {
  original: 'scanToPdf.filterOriginal',
  magic: 'scanToPdf.filterMagic',
  bw: 'scanToPdf.filterBw',
  grayscale: 'scanToPdf.filterGrayscale',
  lighten: 'scanToPdf.filterLighten',
};

const PAGE_SIZE_LABEL_KEYS: Record<ScanPageSize, string> = {
  auto: 'scanToPdf.pageSizeAuto',
  a4: 'scanToPdf.pageSizeA4',
  letter: 'scanToPdf.pageSizeLetter',
  legal: 'scanToPdf.pageSizeLegal',
  a3: 'scanToPdf.pageSizeA3',
};

const MARGIN_LABEL_KEYS: Record<MarginKey, string> = {
  none: 'scanToPdf.marginNone',
  small: 'scanToPdf.marginSmall',
  normal: 'scanToPdf.marginNormal',
};

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/bmp', 'image/gif'];

let idCounter = 0;
function nextId(): string {
  idCounter += 1;
  return `scan-${Date.now().toString(36)}-${idCounter}`;
}

function toBlob(bytes: Uint8Array, type: string): Blob {
  return new Blob([bytes as unknown as BlobPart], { type });
}

function defaultFileName(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `Scan ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}`;
}

function detectOnCanvas(src: HTMLCanvasElement): { quad: Quad; detected: boolean } {
  const small = canvasToSmallRaster(src, DETECT_SIDE);
  const res = detectDocumentQuad(small);
  const quad = clampQuad(
    scaleQuad(res.quad, src.width / small.width, src.height / small.height),
    src.width,
    src.height
  );
  return { quad, detected: res.detected };
}

const iconBtn =
  'inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-[hsl(var(--color-border))] ' +
  'bg-[hsl(var(--color-card))] text-[hsl(var(--color-foreground))] transition-colors ' +
  'hover:bg-[hsl(var(--color-muted))] active:scale-95 disabled:opacity-40 disabled:pointer-events-none';

const fieldLabel = 'block text-sm font-medium text-[hsl(var(--color-foreground))] mb-1.5';
const fieldInput =
  'w-full h-12 rounded-xl border border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] px-3 text-base ' +
  'text-[hsl(var(--color-foreground))] focus:outline-none focus:ring-2 focus:ring-[hsl(var(--color-ring))]';

export function ScanToPdfTool({ className = '' }: ScanToPdfToolProps) {
  const t = useTranslations('common');

  const [view, setView] = useState<View>('home');
  const [pages, setPages] = useState<ScanPage[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<{ message: string; progress: number } | null>(null);

  // Camera
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [facing, setFacing] = useState<'environment' | 'user'>('environment');
  const [cameraReady, setCameraReady] = useState(false);
  const [cameraError, setCameraError] = useState<CameraError | null>(null);
  const [torchAvailable, setTorchAvailable] = useState(false);
  const [torchOn, setTorchOn] = useState(false);

  // Hidden inputs
  const photoInputRef = useRef<HTMLInputElement>(null);
  const importInputRef = useRef<HTMLInputElement>(null);
  const retakeIndexRef = useRef<number | null>(null);

  // Edit session (adjust + filter screens)
  const sessionRef = useRef<EditSession | null>(null);
  const [sessionSize, setSessionSize] = useState({ width: 1, height: 1 });
  const [sessionVersion, setSessionVersion] = useState(0);
  const [quad, setQuad] = useState<Quad>(() => fullImageQuad(1, 1));
  const [autoDetected, setAutoDetected] = useState(false);
  const [activeHandle, setActiveHandle] = useState<number | null>(null);
  const displayCanvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const loupeRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<{ handle: number; x: number; y: number; quad: Quad; scale: number } | null>(null);

  // Filter screen
  const warpedRef = useRef<RasterImage | null>(null);
  const previewBaseRef = useRef<RasterImage | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement>(null);
  const [previewVersion, setPreviewVersion] = useState(0);
  const [settings, setSettings] = useState<PageSettings>({ filter: 'magic', rotation: 0, brightness: 0, contrast: 0 });
  const lastFilterRef = useRef<ScanFilter>('magic');

  // Export
  const [fileName, setFileName] = useState('');
  const [pageSize, setPageSize] = useState<ScanPageSize>('a4');
  const [margin, setMargin] = useState<MarginKey>('none');
  const [quality, setQuality] = useState(80);
  const [dpi, setDpi] = useState<number>(200);
  const [ocrEnabled, setOcrEnabled] = useState(false);
  const [ocrLanguage, setOcrLanguage] = useState<OCRLanguage>('eng');
  const [status, setStatus] = useState<ProcessingStatus>('idle');
  const [progress, setProgress] = useState(0);
  const [progressMessage, setProgressMessage] = useState('');
  const [result, setResult] = useState<{ blob: Blob; filename: string } | null>(null);
  const cancelledRef = useRef(false);

  const pagesRef = useRef<ScanPage[]>([]);
  pagesRef.current = pages;

  useEffect(() => {
    setFileName((prev) => prev || defaultFileName());
  }, []);

  // Revoke thumbnails on unmount
  useEffect(() => {
    return () => {
      pagesRef.current.forEach((p) => URL.revokeObjectURL(p.thumbUrl));
    };
  }, []);

  const invalidateResult = useCallback(() => {
    setResult(null);
    setStatus('idle');
    setNotice(null);
  }, []);

  /* ------------------------------------------------------------------ */
  /* Camera                                                              */
  /* ------------------------------------------------------------------ */

  const stopCamera = useCallback(() => {
    const stream = streamRef.current;
    if (stream) {
      stream.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    if (videoRef.current) videoRef.current.srcObject = null;
    setCameraReady(false);
    setTorchAvailable(false);
    setTorchOn(false);
  }, []);

  useEffect(() => {
    if (view !== 'camera') return;
    let cancelled = false;

    const start = async () => {
      setCameraError(null);
      setCameraReady(false);
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        setCameraError('unsupported');
        return;
      }
      try {
        let stream: MediaStream;
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: { facingMode: facing, width: { ideal: 3840 }, height: { ideal: 2160 } },
          });
        } catch (err) {
          const name = (err as DOMException)?.name;
          if (name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError') {
            stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
          } else {
            throw err;
          }
        }
        if (cancelled) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        streamRef.current = stream;
        const track = stream.getVideoTracks()[0];
        const caps = (track?.getCapabilities?.() ?? {}) as MediaTrackCapabilities & { torch?: boolean };
        setTorchAvailable(Boolean(caps.torch));
        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          try {
            await video.play();
          } catch {
            // autoplay can be refused; the user can still tap capture once frames arrive
          }
        }
        if (!cancelled) setCameraReady(true);
      } catch (err) {
        if (cancelled) return;
        const name = (err as DOMException)?.name;
        if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
          setCameraError('denied');
        } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
          setCameraError('notFound');
        } else {
          setCameraError('failed');
        }
      }
    };

    void start();
    return () => {
      cancelled = true;
      stopCamera();
    };
  }, [view, facing, stopCamera]);

  const toggleTorch = useCallback(async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    const next = !torchOn;
    try {
      await track.applyConstraints({ advanced: [{ torch: next } as MediaTrackConstraintSet] });
      setTorchOn(next);
    } catch {
      setTorchAvailable(false);
    }
  }, [torchOn]);

  /* ------------------------------------------------------------------ */
  /* Edit session                                                        */
  /* ------------------------------------------------------------------ */

  const openAdjust = useCallback(
    (src: HTMLCanvasElement, opts: { page?: ScanPage; replaceIndex?: number | null } = {}) => {
      sessionRef.current = {
        src,
        pageId: opts.page?.id ?? null,
        replaceIndex: opts.replaceIndex ?? null,
      };
      setSessionSize({ width: src.width, height: src.height });
      if (opts.page) {
        setQuad(opts.page.quad);
        setAutoDetected(false);
        setSettings({
          filter: opts.page.filter,
          rotation: opts.page.rotation,
          brightness: opts.page.brightness,
          contrast: opts.page.contrast,
        });
      } else {
        const found = detectOnCanvas(src);
        setQuad(found.quad);
        setAutoDetected(found.detected);
        setSettings({ filter: lastFilterRef.current, rotation: 0, brightness: 0, contrast: 0 });
      }
      setSessionVersion((v) => v + 1);
      setActiveHandle(null);
      setView('adjust');
    },
    []
  );

  const closeSession = useCallback(() => {
    sessionRef.current = null;
    warpedRef.current = null;
    previewBaseRef.current = null;
    retakeIndexRef.current = null;
    setView('home');
  }, []);

  /** Warp + filter + encode a page without going through the edit screens */
  const renderPage = useCallback(
    async (
      src: HTMLCanvasElement,
      pageQuad: Quad,
      pageSettings: PageSettings,
      onProgress?: (f: number) => void
    ): Promise<Pick<ScanPage, 'result' | 'thumbUrl' | 'width' | 'height'>> => {
      const size = quadOutputSize(pageQuad);
      const warped = await warpPerspective(canvasToRaster(src), pageQuad, size.width, size.height, {
        onProgress: (f) => onProgress?.(f * 0.8),
      });
      await yieldToUi();
      return encodePage(applySettings(warped, pageSettings));
    },
    []
  );

  const captureFromVideo = useCallback(() => {
    const video = videoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight) return;
    try {
      const canvas = drawableToCanvas(video, video.videoWidth, video.videoHeight, MAX_SOURCE_SIDE);
      setError(null);
      invalidateResult();
      openAdjust(canvas, { replaceIndex: retakeIndexRef.current });
    } catch {
      setError(t('scanToPdf.errorCapture'));
    }
  }, [invalidateResult, openAdjust, t]);

  const handleFiles = useCallback(
    async (files: File[]) => {
      const images = files.filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|bmp|gif|heic|heif)$/i.test(f.name));
      if (images.length === 0) return;
      setError(null);
      invalidateResult();

      const replaceIndex = retakeIndexRef.current;
      if (images.length === 1 || replaceIndex !== null) {
        setBusy({ message: t('scanToPdf.busyLoading'), progress: 10 });
        try {
          const canvas = await blobToCanvas(images[0], MAX_SOURCE_SIDE);
          openAdjust(canvas, { replaceIndex });
        } catch {
          setError(t('scanToPdf.errorDecode', { name: images[0].name }));
          retakeIndexRef.current = null;
        } finally {
          setBusy(null);
        }
        return;
      }

      // Several images: detect + crop each automatically, the user can fine-tune afterwards
      const failed: string[] = [];
      const pageSettings: PageSettings = { filter: lastFilterRef.current, rotation: 0, brightness: 0, contrast: 0 };
      for (let i = 0; i < images.length; i++) {
        const base = (i / images.length) * 100;
        setBusy({ message: t('scanToPdf.busyImporting', { current: i + 1, total: images.length }), progress: base });
        try {
          const canvas = await blobToCanvas(images[i], MAX_SOURCE_SIDE);
          const found = detectOnCanvas(canvas);
          const rendered = await renderPage(canvas, found.quad, pageSettings, (f) =>
            setBusy({
              message: t('scanToPdf.busyImporting', { current: i + 1, total: images.length }),
              progress: base + (f * 100) / images.length,
            })
          );
          const original = await canvasToBlob(canvas, 0.92);
          const page: ScanPage = { id: nextId(), original, quad: found.quad, ...pageSettings, ...rendered };
          setPages((prev) => [...prev, page]);
        } catch {
          failed.push(images[i].name);
        }
      }
      setBusy(null);
      if (failed.length > 0) {
        setError(t('scanToPdf.errorDecode', { name: failed.join(', ') }));
      }
    },
    [invalidateResult, openAdjust, renderPage, t]
  );

  const onInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? []);
      e.target.value = '';
      if (files.length === 0) {
        retakeIndexRef.current = null;
        return;
      }
      void handleFiles(files);
    },
    [handleFiles]
  );

  const triggerTakePhoto = useCallback((replaceIndex: number | null = null) => {
    retakeIndexRef.current = replaceIndex;
    photoInputRef.current?.click();
  }, []);

  const triggerImport = useCallback(() => {
    retakeIndexRef.current = null;
    importInputRef.current?.click();
  }, []);

  const openCamera = useCallback(() => {
    retakeIndexRef.current = null;
    setError(null);
    setView('camera');
  }, []);

  /* ---------------------------- adjust screen ------------------------ */

  // Paint the source photo on the adjust stage
  useEffect(() => {
    if (view !== 'adjust') return;
    const session = sessionRef.current;
    const canvas = displayCanvasRef.current;
    if (!session || !canvas) return;
    const scale = Math.min(1, DISPLAY_SIDE / Math.max(session.src.width, session.src.height));
    canvas.width = Math.max(1, Math.round(session.src.width * scale));
    canvas.height = Math.max(1, Math.round(session.src.height * scale));
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(session.src, 0, 0, canvas.width, canvas.height);
    }
  }, [view, sessionVersion]);

  /** Position of handle i: 0-3 corners (TL,TR,BR,BL), 4-7 edge midpoints (top,right,bottom,left) */
  const handlePoint = useCallback(
    (i: number): Point => {
      if (i < 4) return quad[i];
      const a = quad[i - 4];
      const b = quad[(i - 3) % 4];
      return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    },
    [quad]
  );

  const moveHandle = useCallback(
    (start: Quad, handle: number, dx: number, dy: number): Quad | null => {
      const { width, height } = sessionSize;
      const next = start.map((p) => ({ ...p })) as Quad;
      const indices = handle < 4 ? [handle] : [handle - 4, (handle - 3) % 4];
      // Keep the moved points inside the photo (edges move rigidly)
      let ddx = dx;
      let ddy = dy;
      for (const i of indices) {
        ddx = Math.min(width - start[i].x, Math.max(-start[i].x, ddx));
        ddy = Math.min(height - start[i].y, Math.max(-start[i].y, ddy));
      }
      for (const i of indices) {
        next[i] = { x: start[i].x + ddx, y: start[i].y + ddy };
      }
      return isConvexQuad(next, width * height * 0.0004) ? next : null;
    },
    [sessionSize]
  );

  const onHandlePointerDown = useCallback(
    (handle: number) => (e: React.PointerEvent<HTMLButtonElement>) => {
      const stage = stageRef.current;
      if (!stage) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      const rect = stage.getBoundingClientRect();
      dragRef.current = {
        handle,
        x: e.clientX,
        y: e.clientY,
        quad,
        scale: sessionSize.width / Math.max(1, rect.width),
      };
      setActiveHandle(handle);
    },
    [quad, sessionSize.width]
  );

  const onHandlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>) => {
      const drag = dragRef.current;
      if (!drag) return;
      e.preventDefault();
      const next = moveHandle(
        drag.quad,
        drag.handle,
        (e.clientX - drag.x) * drag.scale,
        (e.clientY - drag.y) * drag.scale
      );
      if (next) {
        setQuad(next);
        setAutoDetected(false);
      }
    },
    [moveHandle]
  );

  const onHandlePointerUp = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    dragRef.current = null;
    setActiveHandle(null);
  }, []);

  const onHandleKeyDown = useCallback(
    (handle: number) => (e: React.KeyboardEvent<HTMLButtonElement>) => {
      const step = (e.shiftKey ? 0.02 : 0.004) * Math.max(sessionSize.width, sessionSize.height);
      const delta: Record<string, [number, number]> = {
        ArrowLeft: [-step, 0],
        ArrowRight: [step, 0],
        ArrowUp: [0, -step],
        ArrowDown: [0, step],
      };
      const d = delta[e.key];
      if (!d) return;
      e.preventDefault();
      const next = moveHandle(quad, handle, d[0], d[1]);
      if (next) {
        setQuad(next);
        setAutoDetected(false);
      }
    },
    [moveHandle, quad, sessionSize]
  );

  // Magnifier loupe
  useEffect(() => {
    if (activeHandle === null || view !== 'adjust') return;
    const session = sessionRef.current;
    const loupe = loupeRef.current;
    const stage = stageRef.current;
    if (!session || !loupe || !stage) return;
    const ctx = loupe.getContext('2d');
    if (!ctx) return;
    const p = handlePoint(activeHandle);
    const displayScale = stage.getBoundingClientRect().width / session.src.width;
    // Source pixels covered by the loupe (it is shown at LOUPE_PX / 1.5 CSS px)
    const span = LOUPE_PX / 1.5 / Math.max(1e-6, displayScale * LOUPE_ZOOM);
    const k = LOUPE_PX / span;
    ctx.fillStyle = '#e5e7eb';
    ctx.fillRect(0, 0, LOUPE_PX, LOUPE_PX);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(session.src, p.x - span / 2, p.y - span / 2, span, span, 0, 0, LOUPE_PX, LOUPE_PX);
    // Crop outline
    ctx.strokeStyle = '#2563eb';
    ctx.lineWidth = 3;
    ctx.beginPath();
    quad.forEach((c, i) => {
      const x = (c.x - p.x) * k + LOUPE_PX / 2;
      const y = (c.y - p.y) * k + LOUPE_PX / 2;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.closePath();
    ctx.stroke();
    // Crosshair
    ctx.strokeStyle = 'rgba(255,255,255,0.95)';
    ctx.lineWidth = 5;
    ctx.beginPath();
    ctx.arc(LOUPE_PX / 2, LOUPE_PX / 2, 12, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = '#2563eb';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.arc(LOUPE_PX / 2, LOUPE_PX / 2, 12, 0, Math.PI * 2);
    ctx.stroke();
  }, [activeHandle, quad, view, handlePoint]);

  const autoDetect = useCallback(() => {
    const session = sessionRef.current;
    if (!session) return;
    const found = detectOnCanvas(session.src);
    setQuad(found.quad);
    setAutoDetected(found.detected);
    if (!found.detected) setNotice(t('scanToPdf.noticeNoEdges'));
    else setNotice(null);
  }, [t]);

  const selectFullPage = useCallback(() => {
    setQuad(fullImageQuad(sessionSize.width, sessionSize.height));
    setAutoDetected(false);
  }, [sessionSize]);

  const goToFilter = useCallback(async () => {
    const session = sessionRef.current;
    if (!session) return;
    setError(null);
    setNotice(null);
    setBusy({ message: t('scanToPdf.busyStraightening'), progress: 0 });
    try {
      await yieldToUi();
      const size = quadOutputSize(quad);
      const warped = await warpPerspective(canvasToRaster(session.src), quad, size.width, size.height, {
        onProgress: (f) => setBusy({ message: t('scanToPdf.busyStraightening'), progress: f * 100 }),
      });
      warpedRef.current = warped;
      previewBaseRef.current = downscaleRaster(warped, PREVIEW_SIDE);
      setPreviewVersion((v) => v + 1);
      setView('filter');
    } catch {
      setError(t('scanToPdf.errorProcess'));
    } finally {
      setBusy(null);
    }
  }, [quad, t]);

  /* ---------------------------- filter screen ------------------------ */

  useEffect(() => {
    if (view !== 'filter') return;
    const base = previewBaseRef.current;
    const canvas = previewCanvasRef.current;
    if (!base || !canvas) return;
    const id = requestAnimationFrame(() => {
      try {
        paintRaster(canvas, applySettings(cloneImage(base), settings));
      } catch {
        // preview only
      }
    });
    return () => cancelAnimationFrame(id);
  }, [view, settings, previewVersion]);

  const finishPage = useCallback(async () => {
    const session = sessionRef.current;
    const warped = warpedRef.current;
    if (!session || !warped) return;
    setBusy({ message: t('scanToPdf.busySaving'), progress: 30 });
    try {
      await yieldToUi();
      const rendered = await encodePage(applySettings(warped, settings));
      warpedRef.current = null;
      previewBaseRef.current = null;
      setBusy({ message: t('scanToPdf.busySaving'), progress: 80 });

      const existing = session.pageId ? pagesRef.current.find((p) => p.id === session.pageId) : undefined;
      const original = existing ? existing.original : await canvasToBlob(session.src, 0.92);
      const page: ScanPage = { id: existing?.id ?? nextId(), original, quad, ...settings, ...rendered };
      lastFilterRef.current = settings.filter;

      setPages((prev) => {
        if (existing) {
          const old = prev.find((p) => p.id === existing.id);
          if (old) URL.revokeObjectURL(old.thumbUrl);
          return prev.map((p) => (p.id === existing.id ? page : p));
        }
        if (session.replaceIndex !== null && session.replaceIndex < prev.length) {
          URL.revokeObjectURL(prev[session.replaceIndex].thumbUrl);
          const next = [...prev];
          next[session.replaceIndex] = page;
          return next;
        }
        return [...prev, page];
      });
      invalidateResult();
      closeSession();
    } catch {
      setError(t('scanToPdf.errorProcess'));
    } finally {
      setBusy(null);
    }
  }, [closeSession, invalidateResult, quad, settings, t]);

  /* ---------------------------- page list ---------------------------- */

  const movePage = useCallback(
    (index: number, dir: -1 | 1) => {
      setPages((prev) => {
        const target = index + dir;
        if (target < 0 || target >= prev.length) return prev;
        const next = [...prev];
        [next[index], next[target]] = [next[target], next[index]];
        return next;
      });
      invalidateResult();
    },
    [invalidateResult]
  );

  const deletePage = useCallback(
    (id: string) => {
      setPages((prev) => {
        const page = prev.find((p) => p.id === id);
        if (page) URL.revokeObjectURL(page.thumbUrl);
        return prev.filter((p) => p.id !== id);
      });
      invalidateResult();
    },
    [invalidateResult]
  );

  const editPage = useCallback(
    async (page: ScanPage) => {
      setError(null);
      setBusy({ message: t('scanToPdf.busyLoading'), progress: 20 });
      try {
        const canvas = await blobToCanvas(page.original, MAX_SOURCE_SIDE);
        openAdjust(canvas, { page });
      } catch {
        setError(t('scanToPdf.errorProcess'));
      } finally {
        setBusy(null);
      }
    },
    [openAdjust, t]
  );

  const clearAll = useCallback(() => {
    pagesRef.current.forEach((p) => URL.revokeObjectURL(p.thumbUrl));
    setPages([]);
    setError(null);
    invalidateResult();
    setFileName(defaultFileName());
  }, [invalidateResult]);

  /* ---------------------------- export ------------------------------- */

  const runExport = useCallback(
    async (kind: 'pdf' | 'zip') => {
      const list = pagesRef.current;
      if (list.length === 0) return;
      cancelledRef.current = false;
      setError(null);
      setNotice(null);
      setResult(null);
      setStatus('processing');
      setProgress(0);
      setProgressMessage(t('scanToPdf.progressPreparing'));
      const base = sanitizeBaseName(fileName, 'scan');
      const marginPt = MARGINS[margin];
      const q = Math.min(1, Math.max(0.3, quality / 100));
      const encodeShare = kind === 'pdf' && ocrEnabled ? 30 : 85;

      try {
        const encoded: { bytes: Uint8Array; width: number; height: number }[] = [];
        for (let i = 0; i < list.length; i++) {
          if (cancelledRef.current) throw new Error('cancelled');
          setProgressMessage(t('scanToPdf.progressPage', { current: i + 1, total: list.length }));
          const page = list[i];
          const target =
            kind === 'pdf'
              ? targetPixelSize(page.width, page.height, pageSize, marginPt, dpi)
              : { width: page.width, height: page.height };
          const out = await reencodeJpeg(page.result, target.width, target.height, q);
          encoded.push({
            bytes: new Uint8Array(await out.blob.arrayBuffer()),
            width: out.width,
            height: out.height,
          });
          setProgress(((i + 1) / list.length) * encodeShare);
        }

        if (kind === 'zip') {
          setProgressMessage(t('scanToPdf.progressZip'));
          const zip = await buildJpgZip(encoded, base);
          if (cancelledRef.current) throw new Error('cancelled');
          setResult({ blob: toBlob(zip, 'application/zip'), filename: `${base}.zip` });
          setProgress(100);
          setStatus('complete');
          return;
        }

        setProgressMessage(t('scanToPdf.progressPdf'));
        const pdfBytes = await buildScanPdf(encoded, { pageSize, margin: marginPt, title: base });
        let blob = toBlob(pdfBytes, 'application/pdf');
        if (cancelledRef.current) throw new Error('cancelled');

        if (ocrEnabled) {
          setProgress(encodeShare + 5);
          setProgressMessage(t('scanToPdf.progressOcr'));
          try {
            const file = new File([blob], `${base}.pdf`, { type: 'application/pdf' });
            const output = await ocrPDF(
              file,
              { languages: [ocrLanguage], outputFormat: 'searchable-pdf', scale: 2, pages: [] },
              (p, message) => {
                if (cancelledRef.current) return;
                setProgress(encodeShare + 5 + (Math.min(100, Math.max(0, p)) / 100) * (95 - encodeShare));
                setProgressMessage(message || t('scanToPdf.progressOcr'));
              }
            );
            if (cancelledRef.current) throw new Error('cancelled');
            if (output.success && output.result && !Array.isArray(output.result)) {
              blob = output.result;
            } else {
              setNotice(t('scanToPdf.noticeOcrFailed'));
            }
          } catch (err) {
            if (err instanceof Error && err.message === 'cancelled') throw err;
            setNotice(t('scanToPdf.noticeOcrFailed'));
          }
        }

        setResult({ blob, filename: `${base}.pdf` });
        setProgress(100);
        setStatus('complete');
      } catch (err) {
        if (cancelledRef.current || (err instanceof Error && err.message === 'cancelled')) {
          setStatus('idle');
          return;
        }
        setError(t('scanToPdf.errorExport'));
        setStatus('error');
      }
    },
    [dpi, fileName, margin, ocrEnabled, ocrLanguage, pageSize, quality, t]
  );

  const cancelExport = useCallback(() => {
    cancelledRef.current = true;
    setStatus('idle');
  }, []);

  /* ---------------------------- render ------------------------------- */

  const stageStyle = useMemo<React.CSSProperties>(() => {
    const ratio = sessionSize.width / Math.max(1, sessionSize.height);
    return {
      aspectRatio: `${sessionSize.width} / ${sessionSize.height}`,
      width: `min(100%, calc(62vh * ${ratio.toFixed(5)}))`,
    };
  }, [sessionSize]);

  const polygonPoints = quad
    .map((p) => `${((p.x / sessionSize.width) * 100).toFixed(3)},${((p.y / sessionSize.height) * 100).toFixed(3)}`)
    .join(' ');

  const loupeOnRight =
    activeHandle !== null ? handlePoint(activeHandle).x < sessionSize.width / 2 : false;

  const isExporting = status === 'processing';
  const interactionLocked = busy !== null || isExporting;

  const handleLabels = [
    t('scanToPdf.handleTopLeft'),
    t('scanToPdf.handleTopRight'),
    t('scanToPdf.handleBottomRight'),
    t('scanToPdf.handleBottomLeft'),
    t('scanToPdf.handleTop'),
    t('scanToPdf.handleRight'),
    t('scanToPdf.handleBottom'),
    t('scanToPdf.handleLeft'),
  ];

  const captureButtons = (compact: boolean) => (
    <div className={`grid gap-3 ${compact ? 'grid-cols-3' : 'grid-cols-1 sm:grid-cols-3'}`}>
      {[
        { key: 'camera', icon: ScanLine, label: t('scanToPdf.scanWithCamera'), hint: t('scanToPdf.scanWithCameraHint'), onClick: openCamera, primary: true },
        { key: 'photo', icon: Camera, label: t('scanToPdf.takePhoto'), hint: t('scanToPdf.takePhotoHint'), onClick: () => triggerTakePhoto(null), primary: false },
        { key: 'import', icon: ImagePlus, label: t('scanToPdf.importImages'), hint: t('scanToPdf.importImagesHint'), onClick: triggerImport, primary: false },
      ].map(({ key, icon: Icon, label, hint, onClick, primary }) => (
        <button
          key={key}
          type="button"
          onClick={onClick}
          disabled={interactionLocked}
          className={
            `flex items-center gap-3 rounded-2xl border text-left transition-colors active:scale-[0.98] disabled:opacity-50 ` +
            (compact ? 'min-h-[64px] flex-col justify-center gap-1.5 p-2 text-center ' : 'min-h-[72px] p-4 ') +
            (primary
              ? 'border-transparent bg-[hsl(var(--color-primary))] text-[hsl(var(--color-primary-foreground))] hover:bg-[hsl(var(--color-primary-hover))]'
              : 'border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] text-[hsl(var(--color-foreground))] hover:bg-[hsl(var(--color-muted))]')
          }
        >
          <Icon className={compact ? 'h-6 w-6' : 'h-7 w-7 shrink-0'} aria-hidden="true" />
          <span className="min-w-0">
            <span className={`block font-semibold ${compact ? 'text-xs leading-tight' : 'text-base'}`}>{label}</span>
            {!compact && <span className="block text-sm opacity-80">{hint}</span>}
          </span>
        </button>
      ))}
    </div>
  );

  return (
    <div className={`space-y-5 ${className}`.trim()}>
      {/* Hidden inputs: native camera (most reliable in WebViews) and gallery import */}
      <input
        ref={photoInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={onInputChange}
        aria-hidden="true"
        tabIndex={-1}
      />
      <input
        ref={importInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={onInputChange}
        aria-hidden="true"
        tabIndex={-1}
      />

      {error && (
        <div role="alert" className="flex items-start gap-3 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">
          <span className="flex-1">{error}</span>
          <button type="button" onClick={() => setError(null)} aria-label={t('scanToPdf.dismiss')} className="-m-2 p-2">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}
      {notice && (
        <div className="flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">
          <span className="flex-1">{notice}</span>
          <button type="button" onClick={() => setNotice(null)} aria-label={t('scanToPdf.dismiss')} className="-m-2 p-2">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {busy && (
        <div className="rounded-xl border border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] p-4" aria-live="polite">
          <div className="mb-2 flex items-center gap-2 text-sm font-medium text-[hsl(var(--color-foreground))]">
            <RefreshCw className="h-4 w-4 animate-spin text-[hsl(var(--color-primary))]" aria-hidden="true" />
            {busy.message}
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-[hsl(var(--color-muted))]">
            <div
              className="h-full rounded-full bg-[hsl(var(--color-primary))] transition-[width] duration-150"
              style={{ width: `${Math.round(Math.min(100, Math.max(4, busy.progress)))}%` }}
            />
          </div>
        </div>
      )}

      {/* ------------------------------ HOME ------------------------------ */}
      {view === 'home' && pages.length === 0 && (
        <Card variant="outlined" className="space-y-5 p-5 sm:p-6">
          <div>
            <h2 className="text-lg font-semibold text-[hsl(var(--color-foreground))]">{t('scanToPdf.startTitle')}</h2>
            <p className="mt-1 text-sm text-[hsl(var(--color-muted-foreground))]">{t('scanToPdf.startDescription')}</p>
          </div>
          {captureButtons(false)}
          <div className="hidden md:block">
            <FileUploader
              accept={IMAGE_TYPES}
              multiple
              maxFiles={100}
              onFilesSelected={(files) => { retakeIndexRef.current = null; void handleFiles(files); }}
              onError={setError}
              disabled={interactionLocked}
              label={t('scanToPdf.uploadLabel')}
              description={t('scanToPdf.uploadDescription')}
            />
          </div>
          <p className="text-sm text-[hsl(var(--color-muted-foreground))]">{t('scanToPdf.tip')}</p>
        </Card>
      )}

      {view === 'home' && pages.length > 0 && (
        <>
          <Card variant="outlined" className="space-y-4 p-4 sm:p-6">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-lg font-semibold text-[hsl(var(--color-foreground))]">
                {t('scanToPdf.pagesTitle', { count: pages.length })}
              </h2>
              <Button variant="ghost" size="sm" onClick={clearAll} disabled={interactionLocked}>
                {t('scanToPdf.clearAll')}
              </Button>
            </div>

            <ol className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              {pages.map((page, index) => (
                <li
                  key={page.id}
                  className="flex gap-3 rounded-2xl border border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] p-3"
                >
                  <button
                    type="button"
                    onClick={() => void editPage(page)}
                    disabled={interactionLocked}
                    aria-label={t('scanToPdf.editPage', { number: index + 1 })}
                    className="relative h-32 w-24 shrink-0 overflow-hidden rounded-lg border border-[hsl(var(--color-border))] bg-[hsl(var(--color-muted))]"
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={page.thumbUrl} alt="" className="h-full w-full object-contain" draggable={false} />
                    <span className="absolute left-1 top-1 rounded-md bg-[hsl(var(--color-primary))] px-1.5 py-0.5 text-xs font-semibold text-[hsl(var(--color-primary-foreground))]">
                      {index + 1}
                    </span>
                  </button>
                  <div className="flex min-w-0 flex-1 flex-col justify-between gap-2">
                    <div>
                      <p className="font-medium text-[hsl(var(--color-foreground))]">
                        {t('scanToPdf.pageLabel', { number: index + 1 })}
                      </p>
                      <p className="text-xs text-[hsl(var(--color-muted-foreground))]">
                        {page.width} × {page.height} px · {t(FILTER_LABEL_KEYS[page.filter])}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <button type="button" className={iconBtn} onClick={() => movePage(index, -1)} disabled={interactionLocked || index === 0} aria-label={t('scanToPdf.moveUp')} title={t('scanToPdf.moveUp')}>
                        <ArrowUp className="h-5 w-5" />
                      </button>
                      <button type="button" className={iconBtn} onClick={() => movePage(index, 1)} disabled={interactionLocked || index === pages.length - 1} aria-label={t('scanToPdf.moveDown')} title={t('scanToPdf.moveDown')}>
                        <ArrowDown className="h-5 w-5" />
                      </button>
                      <button type="button" className={iconBtn} onClick={() => void editPage(page)} disabled={interactionLocked} aria-label={t('scanToPdf.edit')} title={t('scanToPdf.edit')}>
                        <Crop className="h-5 w-5" />
                      </button>
                      <button type="button" className={iconBtn} onClick={() => triggerTakePhoto(index)} disabled={interactionLocked} aria-label={t('scanToPdf.retake')} title={t('scanToPdf.retake')}>
                        <Camera className="h-5 w-5" />
                      </button>
                      <button type="button" className={`${iconBtn} text-red-600`} onClick={() => deletePage(page.id)} disabled={interactionLocked} aria-label={t('scanToPdf.delete')} title={t('scanToPdf.delete')}>
                        <Trash2 className="h-5 w-5" />
                      </button>
                    </div>
                  </div>
                </li>
              ))}
            </ol>

            <div>
              <p className="mb-2 text-sm font-medium text-[hsl(var(--color-foreground))]">{t('scanToPdf.addMore')}</p>
              {captureButtons(true)}
            </div>
          </Card>

          <Card variant="outlined" className="space-y-4 p-4 sm:p-6">
            <h2 className="text-lg font-semibold text-[hsl(var(--color-foreground))]">{t('scanToPdf.exportTitle')}</h2>

            <div>
              <label htmlFor="scan-file-name" className={fieldLabel}>{t('scanToPdf.fileName')}</label>
              <input
                id="scan-file-name"
                type="text"
                value={fileName}
                onChange={(e) => { setFileName(e.target.value); invalidateResult(); }}
                disabled={isExporting}
                className={fieldInput}
                autoComplete="off"
                enterKeyHint="done"
              />
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="scan-page-size" className={fieldLabel}>{t('scanToPdf.pageSize')}</label>
                <select id="scan-page-size" value={pageSize} onChange={(e) => { setPageSize(e.target.value as ScanPageSize); invalidateResult(); }} disabled={isExporting} className={fieldInput}>
                  {SCAN_PAGE_SIZE_ORDER.map((size) => (
                    <option key={size} value={size}>{t(PAGE_SIZE_LABEL_KEYS[size])}</option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="scan-margin" className={fieldLabel}>{t('scanToPdf.margin')}</label>
                <select id="scan-margin" value={margin} onChange={(e) => { setMargin(e.target.value as MarginKey); invalidateResult(); }} disabled={isExporting} className={fieldInput}>
                  {(Object.keys(MARGINS) as MarginKey[]).map((key) => (
                    <option key={key} value={key}>{t(MARGIN_LABEL_KEYS[key])}</option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="scan-dpi" className={fieldLabel}>{t('scanToPdf.resolution')}</label>
                <select id="scan-dpi" value={dpi} onChange={(e) => { setDpi(Number(e.target.value)); invalidateResult(); }} disabled={isExporting} className={fieldInput}>
                  {DPI_OPTIONS.map((value) => (
                    <option key={value} value={value}>{t('scanToPdf.dpiValue', { dpi: value })}</option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="scan-quality" className={fieldLabel}>{t('scanToPdf.quality', { value: quality })}</label>
                <input
                  id="scan-quality"
                  type="range"
                  min={40}
                  max={100}
                  step={5}
                  value={quality}
                  onChange={(e) => { setQuality(Number(e.target.value)); invalidateResult(); }}
                  disabled={isExporting}
                  className="h-12 w-full accent-[hsl(var(--color-primary))]"
                />
              </div>
            </div>

            <div className="rounded-xl border border-[hsl(var(--color-border))] bg-[hsl(var(--color-muted))] p-3">
              <label className="flex min-h-[44px] cursor-pointer items-center gap-3">
                <input
                  type="checkbox"
                  checked={ocrEnabled}
                  onChange={(e) => { setOcrEnabled(e.target.checked); invalidateResult(); }}
                  disabled={isExporting}
                  className="h-5 w-5 accent-[hsl(var(--color-primary))]"
                />
                <span>
                  <span className="block font-medium text-[hsl(var(--color-foreground))]">{t('scanToPdf.makeSearchable')}</span>
                  <span className="block text-sm text-[hsl(var(--color-muted-foreground))]">{t('scanToPdf.makeSearchableHint')}</span>
                </span>
              </label>
              {ocrEnabled && (
                <div className="mt-3">
                  <label htmlFor="scan-ocr-lang" className={fieldLabel}>{t('scanToPdf.ocrLanguage')}</label>
                  <select id="scan-ocr-lang" value={ocrLanguage} onChange={(e) => { setOcrLanguage(e.target.value as OCRLanguage); invalidateResult(); }} disabled={isExporting} className={fieldInput}>
                    {OCR_LANGUAGES.map((lang) => (
                      <option key={lang} value={lang}>{OCR_LANGUAGE_NAMES[lang]}</option>
                    ))}
                  </select>
                </div>
              )}
            </div>

            {isExporting && (
              <ProcessingProgress progress={progress} status={status} message={progressMessage} onCancel={cancelExport} showPercentage />
            )}

            <div className="flex flex-col gap-3 sm:flex-row">
              <Button variant="primary" size="lg" className="min-h-[52px] flex-1" onClick={() => void runExport('pdf')} disabled={interactionLocked}>
                <FileText className="mr-2 h-5 w-5" aria-hidden="true" />
                {t('scanToPdf.createPdf')}
              </Button>
              <Button variant="outline" size="lg" className="min-h-[52px] flex-1" onClick={() => void runExport('zip')} disabled={interactionLocked}>
                <FileArchive className="mr-2 h-5 w-5" aria-hidden="true" />
                {t('scanToPdf.exportJpgZip')}
              </Button>
            </div>

            {status === 'complete' && result && (
              <div className="flex flex-col gap-3 rounded-xl border border-green-200 bg-green-50 p-4 sm:flex-row sm:items-center sm:justify-between">
                <p className="flex items-center gap-2 text-sm font-medium text-green-800">
                  <Check className="h-5 w-5" aria-hidden="true" />
                  {t('scanToPdf.ready', { name: result.filename })}
                </p>
                <DownloadButton file={result.blob} filename={result.filename} variant="primary" size="lg" showFileSize />
              </div>
            )}
          </Card>
        </>
      )}

      {/* ------------------------------ CAMERA ---------------------------- */}
      {view === 'camera' && (
        <Card variant="outlined" className="space-y-4 p-3 sm:p-5">
          <div className="flex items-center justify-between gap-2">
            <Button variant="ghost" size="sm" className="min-h-[44px]" onClick={() => setView('home')}>
              <ArrowLeft className="mr-1.5 h-5 w-5" aria-hidden="true" />
              {t('scanToPdf.back')}
            </Button>
            <span className="text-sm text-[hsl(var(--color-muted-foreground))]">{t('scanToPdf.cameraHint')}</span>
          </div>

          {cameraError ? (
            <div className="space-y-4 rounded-2xl border border-amber-200 bg-amber-50 p-5 text-amber-900">
              <p className="font-semibold">
                {cameraError === 'denied' && t('scanToPdf.cameraDeniedTitle')}
                {cameraError === 'notFound' && t('scanToPdf.cameraNotFoundTitle')}
                {cameraError === 'unsupported' && t('scanToPdf.cameraUnsupportedTitle')}
                {cameraError === 'failed' && t('scanToPdf.cameraFailedTitle')}
              </p>
              <p className="text-sm">{t('scanToPdf.cameraFallbackHint')}</p>
              <div className="flex flex-col gap-3 sm:flex-row">
                <Button variant="primary" size="lg" className="min-h-[52px]" onClick={() => { setView('home'); triggerTakePhoto(null); }}>
                  <Camera className="mr-2 h-5 w-5" aria-hidden="true" />
                  {t('scanToPdf.takePhoto')}
                </Button>
                <Button variant="outline" size="lg" className="min-h-[52px]" onClick={() => { setView('home'); triggerImport(); }}>
                  <ImagePlus className="mr-2 h-5 w-5" aria-hidden="true" />
                  {t('scanToPdf.importImages')}
                </Button>
              </div>
            </div>
          ) : (
            <>
              <div className="relative mx-auto flex max-h-[62vh] min-h-[240px] w-full items-center justify-center overflow-hidden rounded-2xl border border-[hsl(var(--color-border))] bg-zinc-200">
                <video
                  ref={videoRef}
                  playsInline
                  muted
                  autoPlay
                  className="max-h-[62vh] w-full object-contain"
                />
                {!cameraReady && (
                  <div className="absolute inset-0 flex items-center justify-center gap-2 text-sm font-medium text-zinc-600">
                    <RefreshCw className="h-4 w-4 animate-spin" aria-hidden="true" />
                    {t('scanToPdf.cameraStarting')}
                  </div>
                )}
              </div>
              <div className="flex items-center justify-around gap-4 pb-1">
                <button
                  type="button"
                  className={`${iconBtn} !h-14 !w-14 !rounded-full`}
                  onClick={() => setFacing((f) => (f === 'environment' ? 'user' : 'environment'))}
                  aria-label={t('scanToPdf.switchCamera')}
                  title={t('scanToPdf.switchCamera')}
                >
                  <SwitchCamera className="h-6 w-6" />
                </button>
                <button
                  type="button"
                  onClick={captureFromVideo}
                  disabled={!cameraReady}
                  aria-label={t('scanToPdf.capture')}
                  title={t('scanToPdf.capture')}
                  className="flex h-20 w-20 items-center justify-center rounded-full border-4 border-[hsl(var(--color-primary))] bg-[hsl(var(--color-card))] transition-transform active:scale-90 disabled:opacity-40"
                >
                  <span className="block h-14 w-14 rounded-full bg-[hsl(var(--color-primary))]" />
                </button>
                <button
                  type="button"
                  className={`${iconBtn} !h-14 !w-14 !rounded-full ${torchOn ? '!bg-amber-100 !border-amber-300' : ''}`}
                  onClick={() => void toggleTorch()}
                  disabled={!torchAvailable}
                  aria-label={t('scanToPdf.torch')}
                  aria-pressed={torchOn}
                  title={t('scanToPdf.torch')}
                >
                  {torchOn ? <Flashlight className="h-6 w-6" /> : <FlashlightOff className="h-6 w-6" />}
                </button>
              </div>
            </>
          )}
        </Card>
      )}

      {/* ------------------------------ ADJUST ---------------------------- */}
      {view === 'adjust' && (
        <Card variant="outlined" className="space-y-4 p-3 sm:p-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-[hsl(var(--color-foreground))]">{t('scanToPdf.adjustTitle')}</h2>
              <p className="text-sm text-[hsl(var(--color-muted-foreground))]">
                {autoDetected ? t('scanToPdf.adjustDetected') : t('scanToPdf.adjustHint')}
              </p>
            </div>
          </div>

          <div className="relative select-none rounded-2xl bg-[hsl(var(--color-muted))] p-5">
            <div ref={stageRef} className="relative mx-auto" style={{ ...stageStyle, touchAction: 'none' }}>
              <canvas ref={displayCanvasRef} className="block h-full w-full rounded-sm" />
              <svg className="pointer-events-none absolute inset-0 h-full w-full overflow-visible" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                <polygon points={polygonPoints} fill="rgba(37,99,235,0.12)" stroke="#ffffff" strokeWidth={5} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
                <polygon points={polygonPoints} fill="none" stroke="#2563eb" strokeWidth={2.5} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
              </svg>
              {Array.from({ length: 8 }, (_, i) => {
                const p = handlePoint(i);
                const isCorner = i < 4;
                const horizontalEdge = i === 4 || i === 6;
                return (
                  <button
                    key={i}
                    type="button"
                    aria-label={handleLabels[i]}
                    onPointerDown={onHandlePointerDown(i)}
                    onPointerMove={onHandlePointerMove}
                    onPointerUp={onHandlePointerUp}
                    onPointerCancel={onHandlePointerUp}
                    onKeyDown={onHandleKeyDown(i)}
                    disabled={busy !== null}
                    className={`absolute flex -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--color-ring))] ${isCorner ? 'h-12 w-12 cursor-grab' : 'h-10 w-10 cursor-move'}`}
                    style={{
                      left: `${(p.x / sessionSize.width) * 100}%`,
                      top: `${(p.y / sessionSize.height) * 100}%`,
                      touchAction: 'none',
                      zIndex: isCorner ? 3 : 2,
                    }}
                  >
                    {isCorner ? (
                      <span className={`block rounded-full border-[3px] border-white bg-[#2563eb] shadow-md transition-transform ${activeHandle === i ? 'h-7 w-7 scale-110' : 'h-6 w-6'}`} />
                    ) : (
                      <span className={`block rounded-full border-2 border-[#2563eb] bg-white shadow ${horizontalEdge ? 'h-2.5 w-7' : 'h-7 w-2.5'}`} />
                    )}
                  </button>
                );
              })}
            </div>

            {activeHandle !== null && (
              <canvas
                ref={loupeRef}
                width={LOUPE_PX}
                height={LOUPE_PX}
                aria-hidden="true"
                className={`pointer-events-none absolute top-2 z-10 h-32 w-32 rounded-full border-4 border-white bg-zinc-200 shadow-lg ${loupeOnRight ? 'right-2' : 'left-2'}`}
              />
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <Button variant="outline" size="md" className="min-h-[48px]" onClick={autoDetect} disabled={busy !== null}>
              <Wand2 className="mr-2 h-5 w-5" aria-hidden="true" />
              {t('scanToPdf.autoDetect')}
            </Button>
            <Button variant="outline" size="md" className="min-h-[48px]" onClick={selectFullPage} disabled={busy !== null}>
              <Maximize className="mr-2 h-5 w-5" aria-hidden="true" />
              {t('scanToPdf.fullImage')}
            </Button>
            <Button variant="ghost" size="lg" className="min-h-[52px]" onClick={closeSession} disabled={busy !== null}>
              {t('scanToPdf.cancel')}
            </Button>
            <Button variant="primary" size="lg" className="min-h-[52px]" onClick={() => void goToFilter()} disabled={busy !== null}>
              {t('scanToPdf.next')}
            </Button>
          </div>
        </Card>
      )}

      {/* ------------------------------ FILTER ---------------------------- */}
      {view === 'filter' && (
        <Card variant="outlined" className="space-y-4 p-3 sm:p-5">
          <h2 className="text-lg font-semibold text-[hsl(var(--color-foreground))]">{t('scanToPdf.enhanceTitle')}</h2>

          <div className="flex items-center justify-center rounded-2xl bg-[hsl(var(--color-muted))] p-3">
            <canvas
              ref={previewCanvasRef}
              className="max-h-[52vh] max-w-full rounded-sm border border-[hsl(var(--color-border))] bg-white object-contain shadow-sm"
            />
          </div>

          <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1" role="radiogroup" aria-label={t('scanToPdf.filterLabel')}>
            {SCAN_FILTERS.map((f) => {
              const selected = settings.filter === f;
              return (
                <button
                  key={f}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => setSettings((s) => ({ ...s, filter: f }))}
                  disabled={busy !== null}
                  className={
                    'min-h-[48px] shrink-0 rounded-full border px-4 text-sm font-medium transition-colors ' +
                    (selected
                      ? 'border-transparent bg-[hsl(var(--color-primary))] text-[hsl(var(--color-primary-foreground))]'
                      : 'border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] text-[hsl(var(--color-foreground))] hover:bg-[hsl(var(--color-muted))]')
                  }
                >
                  {t(FILTER_LABEL_KEYS[f])}
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-3">
            <button type="button" className={`${iconBtn} !h-12 !w-12`} onClick={() => setSettings((s) => ({ ...s, rotation: (s.rotation + 3) % 4 }))} disabled={busy !== null} aria-label={t('scanToPdf.rotateLeft')} title={t('scanToPdf.rotateLeft')}>
              <RotateCcw className="h-5 w-5" />
            </button>
            <button type="button" className={`${iconBtn} !h-12 !w-12`} onClick={() => setSettings((s) => ({ ...s, rotation: (s.rotation + 1) % 4 }))} disabled={busy !== null} aria-label={t('scanToPdf.rotateRight')} title={t('scanToPdf.rotateRight')}>
              <RotateCw className="h-5 w-5" />
            </button>
            <button
              type="button"
              className="ml-auto min-h-[44px] rounded-xl px-3 text-sm font-medium text-[hsl(var(--color-primary))] disabled:opacity-40"
              onClick={() => setSettings((s) => ({ ...s, brightness: 0, contrast: 0 }))}
              disabled={busy !== null || (settings.brightness === 0 && settings.contrast === 0)}
            >
              {t('scanToPdf.resetAdjustments')}
            </button>
          </div>

          <div className="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2">
            <div>
              <label htmlFor="scan-brightness" className={fieldLabel}>{t('scanToPdf.brightness', { value: settings.brightness })}</label>
              <input id="scan-brightness" type="range" min={-60} max={60} step={5} value={settings.brightness} onChange={(e) => setSettings((s) => ({ ...s, brightness: Number(e.target.value) }))} disabled={busy !== null} className="h-11 w-full accent-[hsl(var(--color-primary))]" />
            </div>
            <div>
              <label htmlFor="scan-contrast" className={fieldLabel}>{t('scanToPdf.contrast', { value: settings.contrast })}</label>
              <input id="scan-contrast" type="range" min={-60} max={60} step={5} value={settings.contrast} onChange={(e) => setSettings((s) => ({ ...s, contrast: Number(e.target.value) }))} disabled={busy !== null} className="h-11 w-full accent-[hsl(var(--color-primary))]" />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <Button variant="outline" size="lg" className="min-h-[52px]" onClick={() => setView('adjust')} disabled={busy !== null}>
              <Crop className="mr-2 h-5 w-5" aria-hidden="true" />
              {t('scanToPdf.backToCrop')}
            </Button>
            <Button variant="primary" size="lg" className="min-h-[52px]" onClick={() => void finishPage()} disabled={busy !== null}>
              <Check className="mr-2 h-5 w-5" aria-hidden="true" />
              {t('scanToPdf.done')}
            </Button>
          </div>
        </Card>
      )}
    </div>
  );
}

/** Encode a finished page raster as JPEG and build its thumbnail */
async function encodePage(
  image: RasterImage
): Promise<Pick<ScanPage, 'result' | 'thumbUrl' | 'width' | 'height'>> {
  const canvas = rasterToCanvas(image);
  const result = await canvasToBlob(canvas, 0.95);
  const thumbCanvas = drawableToCanvas(canvas, canvas.width, canvas.height, THUMB_SIDE);
  const thumb = await canvasToBlob(thumbCanvas, 0.8);
  return { result, thumbUrl: URL.createObjectURL(thumb), width: canvas.width, height: canvas.height };
}

export default ScanToPdfTool;

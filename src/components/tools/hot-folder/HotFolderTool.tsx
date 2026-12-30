'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  FolderInput,
  FolderOpen,
  FolderOutput,
  Info,
  Pause,
  Play,
  RefreshCw,
  Square,
  Trash2,
  XCircle,
  Zap,
} from 'lucide-react';
import { FileUploader } from '../FileUploader';
import { ProcessingProgress, ProcessingStatus } from '../ProcessingProgress';
import { DownloadButton } from '../DownloadButton';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { OCR_LANGUAGES, OCR_LANGUAGE_NAMES } from '@/lib/pdf/processors/ocr';
import { getSavedWorkflows } from '@/lib/workflow/storage';
import { createZip } from '@/lib/zip';
import {
  HotFolderEngine,
  MemoryHotFolderFS,
  extensionFilter,
  errorMessage,
  uniqueName,
  type HotCounters,
  type HotFileInfo,
  type HotFolderFileSystem,
  type HotLogEntry,
} from '@/lib/hot-folder/engine';
import {
  DEFAULT_HOT_ACTION_SETTINGS,
  HOT_ACTIONS,
  HOT_ACTION_IDS,
  createActionRunner,
  type HotActionId,
  type HotActionSettings,
} from '@/lib/hot-folder/actions';

export interface HotFolderToolProps {
  className?: string;
}

/* ------------------------------------------------------------------ */
/* File System Access API glue                                         */
/* ------------------------------------------------------------------ */

type PermissionMode = { mode: 'read' | 'readwrite' };

interface FsFileHandle {
  kind: 'file';
  name: string;
  getFile(): Promise<File>;
  createWritable(): Promise<{ write(data: Blob): Promise<void>; close(): Promise<void> }>;
  move?: (dir: FsDirHandle, name?: string) => Promise<void>;
}

interface FsDirHandle {
  kind: 'directory';
  name: string;
  values(): AsyncIterable<FsFileHandle | FsDirHandle>;
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<FsFileHandle>;
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<FsDirHandle>;
  removeEntry(name: string): Promise<void>;
  isSameEntry(other: FsDirHandle): Promise<boolean>;
  queryPermission?: (desc: PermissionMode) => Promise<PermissionState>;
  requestPermission?: (desc: PermissionMode) => Promise<PermissionState>;
}

type DirectoryPicker = (opts?: { mode?: 'read' | 'readwrite'; id?: string }) => Promise<FsDirHandle>;

function getDirectoryPicker(): DirectoryPicker | null {
  if (typeof window === 'undefined') return null;
  const picker = (window as unknown as { showDirectoryPicker?: DirectoryPicker }).showDirectoryPicker;
  return typeof picker === 'function' ? picker.bind(window) : null;
}

const PROCESSED_DIR = 'processed';

class DirectoryHandleFS implements HotFolderFileSystem {
  constructor(
    private readonly input: FsDirHandle,
    private readonly output: FsDirHandle
  ) {}

  async listInput(): Promise<HotFileInfo[]> {
    const files: HotFileInfo[] = [];
    for await (const entry of this.input.values()) {
      if (entry.kind !== 'file') continue;
      // Skip temporary / partial downloads and hidden files.
      if (/^[.~]|\.(crdownload|part|tmp)$/i.test(entry.name)) continue;
      try {
        const file = await entry.getFile();
        files.push({ name: file.name, size: file.size, lastModified: file.lastModified });
      } catch {
        // Locked by another program (still being written): try again next poll.
      }
    }
    return files;
  }

  async readInput(name: string): Promise<File> {
    const handle = await this.input.getFileHandle(name);
    return handle.getFile();
  }

  async outputExists(name: string): Promise<boolean> {
    try {
      await this.output.getFileHandle(name);
      return true;
    } catch {
      return false;
    }
  }

  async writeOutput(name: string, data: Blob): Promise<void> {
    const handle = await this.output.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    await writable.write(data);
    await writable.close();
  }

  async moveToProcessed(name: string): Promise<void> {
    const dir = await this.input.getDirectoryHandle(PROCESSED_DIR, { create: true });
    const target = await uniqueName(name, async (candidate) => {
      try {
        await dir.getFileHandle(candidate);
        return true;
      } catch {
        return false;
      }
    });
    const source = await this.input.getFileHandle(name);
    if (typeof source.move === 'function') {
      try {
        await source.move(dir, target);
        return;
      } catch {
        // Fall through to copy + delete.
      }
    }
    const file = await source.getFile();
    const copy = await dir.getFileHandle(target, { create: true });
    const writable = await copy.createWritable();
    await writable.write(file);
    await writable.close();
    await this.input.removeEntry(name);
  }
}

async function ensurePermission(handle: FsDirHandle, mode: 'read' | 'readwrite'): Promise<boolean> {
  try {
    if (handle.queryPermission && (await handle.queryPermission({ mode })) === 'granted') return true;
    if (handle.requestPermission) return (await handle.requestPermission({ mode })) === 'granted';
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Persistence                                                         */
/* ------------------------------------------------------------------ */

const CONFIG_KEY = 'pdfcraft_hot_folder_config';
const PROCESSED_KEY = 'pdfcraft_hot_folder_processed';
const HANDLE_DB = 'pdfcraft-hot-folder';
const HANDLE_STORE = 'handles';
const MAX_REMEMBERED = 5000;

interface HotFolderConfig {
  action: HotActionId;
  settings: HotActionSettings;
  intervalSec: number;
  moveProcessed: boolean;
  processExisting: boolean;
}

const DEFAULT_CONFIG: HotFolderConfig = {
  action: 'ocr',
  settings: DEFAULT_HOT_ACTION_SETTINGS,
  intervalSec: 10,
  moveProcessed: true,
  processExisting: false,
};

function loadConfig(): HotFolderConfig {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    if (!raw) return DEFAULT_CONFIG;
    const parsed = JSON.parse(raw) as Partial<HotFolderConfig>;
    const action = parsed.action && parsed.action in HOT_ACTIONS ? parsed.action : DEFAULT_CONFIG.action;
    return {
      ...DEFAULT_CONFIG,
      ...parsed,
      action,
      intervalSec: clampInterval(Number(parsed.intervalSec ?? DEFAULT_CONFIG.intervalSec)),
      settings: { ...DEFAULT_HOT_ACTION_SETTINGS, ...(parsed.settings ?? {}) },
    };
  } catch {
    return DEFAULT_CONFIG;
  }
}

function clampInterval(value: number): number {
  if (!Number.isFinite(value)) return 10;
  return Math.min(3600, Math.max(2, Math.round(value)));
}

/** Processed files are remembered per action and input folder. */
function processedKey(action: string, folder: string): string {
  return `${PROCESSED_KEY}:${action}:${folder}`;
}

function loadProcessed(key: string): string[] {
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function saveProcessed(key: string, list: string[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(list.slice(-MAX_REMEMBERED)));
  } catch {
    // Storage full or unavailable: remembering is best-effort.
  }
}

function openHandleDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(HANDLE_DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(HANDLE_STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function storeHandle(key: string, handle: FsDirHandle): Promise<void> {
  try {
    const db = await openHandleDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(HANDLE_STORE, 'readwrite');
      tx.objectStore(HANDLE_STORE).put(handle, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Remembering folders is optional.
  }
}

async function readHandle(key: string): Promise<FsDirHandle | null> {
  try {
    const db = await openHandleDb();
    const value = await new Promise<unknown>((resolve, reject) => {
      const request = db.transaction(HANDLE_STORE, 'readonly').objectStore(HANDLE_STORE).get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return value && typeof value === 'object' && (value as FsDirHandle).kind === 'directory' ? (value as FsDirHandle) : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Small presentational helpers                                        */
/* ------------------------------------------------------------------ */

const fieldClass =
  'w-full rounded-lg border border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] px-3 py-2 text-sm text-[hsl(var(--color-foreground))] focus:outline-none focus:ring-2 focus:ring-[hsl(var(--color-ring))] disabled:opacity-60';
const labelClass = 'block text-sm font-medium text-[hsl(var(--color-foreground))] mb-1';
const mutedText = 'text-[hsl(var(--color-muted-foreground))]';

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} s`;
  return `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
}

function formatTime(time: number): string {
  return new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function Stat({ icon, label, value }: { icon: React.ReactNode; label: string; value: number | string }) {
  return (
    <div className="flex items-center gap-3 rounded-xl border border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] px-3 py-2.5">
      <div className="shrink-0">{icon}</div>
      <div className="min-w-0">
        <div className="text-lg font-semibold leading-tight text-[hsl(var(--color-foreground))]">{value}</div>
        <div className={`text-xs truncate ${mutedText}`}>{label}</div>
      </div>
    </div>
  );
}

type WatchState = 'idle' | 'watching' | 'paused';

const ZERO_COUNTERS: HotCounters = { processed: 0, failed: 0, outputs: 0, waiting: 0, polls: 0 };

/* ------------------------------------------------------------------ */
/* Component                                                           */
/* ------------------------------------------------------------------ */

export function HotFolderTool({ className = '' }: HotFolderToolProps) {
  const t = useTranslations('common');

  const [supported, setSupported] = useState<boolean | null>(null);
  const [config, setConfig] = useState<HotFolderConfig>(DEFAULT_CONFIG);
  const [configLoaded, setConfigLoaded] = useState(false);
  const [workflows, setWorkflows] = useState<{ id: string; name: string }[]>([]);

  const [inputDir, setInputDir] = useState<FsDirHandle | null>(null);
  const [outputDir, setOutputDir] = useState<FsDirHandle | null>(null);
  const [rememberedInput, setRememberedInput] = useState<FsDirHandle | null>(null);
  const [rememberedOutput, setRememberedOutput] = useState<FsDirHandle | null>(null);

  const [watchState, setWatchState] = useState<WatchState>('idle');
  const [counters, setCounters] = useState<HotCounters>(ZERO_COUNTERS);
  const [log, setLog] = useState<HotLogEntry[]>([]);
  const [currentFile, setCurrentFile] = useState<string | null>(null);
  const [currentProgress, setCurrentProgress] = useState(0);
  const [lastPoll, setLastPoll] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Manual fallback state
  const [manualFiles, setManualFiles] = useState<File[]>([]);
  const [manualStatus, setManualStatus] = useState<ProcessingStatus>('idle');
  const [manualProgress, setManualProgress] = useState(0);
  const [manualMessage, setManualMessage] = useState('');
  const [manualZip, setManualZip] = useState<Blob | null>(null);

  const engineRef = useRef<HotFolderEngine | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const processedKeyRef = useRef<string | null>(null);

  /* ---------- initial load ---------- */
  useEffect(() => {
    setSupported(getDirectoryPicker() !== null);
    setConfig(loadConfig());
    setConfigLoaded(true);
    try {
      setWorkflows(getSavedWorkflows().map((w) => ({ id: w.id, name: w.name })));
    } catch {
      setWorkflows([]);
    }
    if (typeof indexedDB !== 'undefined' && getDirectoryPicker()) {
      void readHandle('input').then(setRememberedInput);
      void readHandle('output').then(setRememberedOutput);
    }
  }, []);

  useEffect(() => {
    if (!configLoaded) return;
    try {
      localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
    } catch {
      // ignore
    }
  }, [config, configLoaded]);

  const stopTimer = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => stopTimer, [stopTimer]);

  const locked = watchState !== 'idle';
  const action = HOT_ACTIONS[config.action];
  const actionLabel = t(`hotFolder.action_${config.action.replace(/-/g, '_')}`);

  const updateSettings = (patch: Partial<HotActionSettings>) =>
    setConfig((c) => ({ ...c, settings: { ...c.settings, ...patch } }));

  const configProblem = useMemo(() => {
    if (config.action === 'workflow' && !workflows.some((w) => w.id === config.settings.workflowId)) {
      return t('hotFolder.errorNoWorkflow');
    }
    if (config.action === 'watermark' && !config.settings.watermarkText.trim()) {
      return t('hotFolder.errorNoWatermarkText');
    }
    return null;
  }, [config.action, config.settings.workflowId, config.settings.watermarkText, workflows, t]);

  /* ---------- folder picking ---------- */
  const pickFolder = async (which: 'input' | 'output') => {
    const picker = getDirectoryPicker();
    if (!picker) return;
    setError(null);
    try {
      const handle = await picker({ mode: 'readwrite', id: `pdfcraft-hot-${which}` });
      if (which === 'input') setInputDir(handle);
      else setOutputDir(handle);
      void storeHandle(which, handle);
    } catch (err) {
      if ((err as DOMException)?.name !== 'AbortError') setError(errorMessage(err));
    }
  };

  const restoreFolders = async () => {
    setError(null);
    let failed = false;
    if (rememberedInput && !inputDir) {
      if (await ensurePermission(rememberedInput, 'readwrite')) setInputDir(rememberedInput);
      else failed = true;
    }
    if (rememberedOutput && !outputDir) {
      if (await ensurePermission(rememberedOutput, 'readwrite')) setOutputDir(rememberedOutput);
      else failed = true;
    }
    if (failed) setError(t('hotFolder.errorPermission'));
  };

  /* ---------- engine ---------- */
  const syncFromEngine = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return;
    setCounters(engine.getCounters());
    setLog(engine.getLog());
    if (processedKeyRef.current) saveProcessed(processedKeyRef.current, engine.getProcessed());
  }, []);

  const runPoll = useCallback(
    async (force = false) => {
      const engine = engineRef.current;
      if (!engine || engine.isBusy) return;
      try {
        await engine.poll({ force });
        setLastPoll(Date.now());
      } catch (err) {
        setError(t('hotFolder.errorPoll', { message: errorMessage(err) }));
      } finally {
        setCurrentFile(null);
        setCurrentProgress(0);
        syncFromEngine();
      }
    },
    [syncFromEngine, t]
  );

  const startTimer = useCallback(() => {
    stopTimer();
    timerRef.current = setInterval(() => void runPoll(false), clampInterval(config.intervalSec) * 1000);
  }, [config.intervalSec, runPoll, stopTimer]);

  const startWatching = async () => {
    setError(null);
    setNotice(null);
    if (!inputDir || !outputDir) {
      setError(t('hotFolder.errorPickFolders'));
      return;
    }
    if (configProblem) {
      setError(configProblem);
      return;
    }
    try {
      if (await inputDir.isSameEntry(outputDir)) {
        setError(t('hotFolder.errorSameFolder'));
        return;
      }
    } catch {
      // isSameEntry unsupported: continue.
    }
    if (!(await ensurePermission(inputDir, 'readwrite')) || !(await ensurePermission(outputDir, 'readwrite'))) {
      setError(t('hotFolder.errorPermission'));
      return;
    }

    const storageKey = processedKey(config.action, inputDir.name);
    processedKeyRef.current = storageKey;
    const engine = new HotFolderEngine({
      fs: new DirectoryHandleFS(inputDir, outputDir),
      run: createActionRunner(config.action, config.settings),
      actionLabel,
      batch: action.isBatch(config.settings),
      accept: extensionFilter(action.extensions),
      moveProcessed: config.moveProcessed,
      processed: loadProcessed(storageKey),
      onProgress: (file, percent) => {
        setCurrentFile(file);
        setCurrentProgress(Math.max(0, Math.min(100, percent)));
      },
      onLog: () => {
        const e = engineRef.current;
        if (e) {
          setLog(e.getLog());
          setCounters(e.getCounters());
        }
      },
    });
    engineRef.current = engine;
    setCounters(ZERO_COUNTERS);
    setLog([]);

    try {
      if (!config.processExisting) await engine.markExistingAsProcessed();
    } catch (err) {
      setError(t('hotFolder.errorPoll', { message: errorMessage(err) }));
      engineRef.current = null;
      return;
    }
    setWatchState('watching');
    startTimer();
    void runPoll(false);
  };

  const pauseWatching = () => {
    stopTimer();
    setWatchState('paused');
  };

  const resumeWatching = () => {
    setWatchState('watching');
    startTimer();
    void runPoll(false);
  };

  const stopWatching = () => {
    stopTimer();
    syncFromEngine();
    setWatchState('idle');
  };

  const processNow = () => {
    engineRef.current?.retryFailed();
    void runPoll(true);
  };

  const forgetProcessed = () => {
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const key = localStorage.key(i);
        if (key && key.startsWith(PROCESSED_KEY)) localStorage.removeItem(key);
      }
      setNotice(t('hotFolder.forgotten'));
    } catch {
      // ignore
    }
  };

  /* ---------- manual fallback ---------- */
  const runManualBatch = async () => {
    if (manualFiles.length === 0) return;
    if (configProblem) {
      setError(configProblem);
      return;
    }
    setError(null);
    setManualZip(null);
    setManualStatus('processing');
    setManualProgress(0);

    const accept = extensionFilter(action.extensions);
    const usable = manualFiles.filter((f) => accept(f.name));
    if (usable.length === 0) {
      setManualStatus('error');
      setError(t('hotFolder.errorNoMatchingFiles'));
      return;
    }

    const memory = new MemoryHotFolderFS();
    usable.forEach((f) => memory.addInput(f));
    let done = 0;
    const engine = new HotFolderEngine({
      fs: memory,
      run: createActionRunner(config.action, config.settings),
      actionLabel,
      batch: action.isBatch(config.settings),
      onProgress: (file, percent) => {
        setManualMessage(file);
        setManualProgress(Math.min(99, ((done + Math.min(percent, 100) / 100) / usable.length) * 100));
      },
      onLog: () => {
        done += 1;
      },
    });
    try {
      await engine.poll({ force: true });
      setLog(engine.getLog());
      setCounters(engine.getCounters());
      if (memory.output.size === 0) {
        setManualStatus('error');
        setError(engine.getLog()[0]?.error || t('hotFolder.errorNothingProduced'));
        return;
      }
      const zip = await createZip(Array.from(memory.output.entries()).map(([filename, blob]) => ({ blob, filename })));
      setManualZip(zip);
      setManualProgress(100);
      setManualStatus('complete');
    } catch (err) {
      setManualStatus('error');
      setError(errorMessage(err));
    }
  };

  /* ---------- render ---------- */
  const acceptedLabel =
    action.extensions.length > 0 ? action.extensions.map((e) => `.${e}`).join(', ') : t('hotFolder.anyFile');

  const uploaderAccept = useMemo(
    () => (action.extensions.length > 0 ? action.extensions.map((e) => `.${e}`) : ['*/*']),
    [action.extensions]
  );

  const actionOptions = (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
      <div className="sm:col-span-2">
        <label htmlFor="hot-action" className={labelClass}>
          {t('hotFolder.actionLabel')}
        </label>
        <select
          id="hot-action"
          className={fieldClass}
          value={config.action}
          disabled={locked}
          onChange={(e) => setConfig((c) => ({ ...c, action: e.target.value as HotActionId }))}
        >
          {HOT_ACTION_IDS.map((id) => (
            <option key={id} value={id}>
              {t(`hotFolder.action_${id.replace(/-/g, '_')}`)}
            </option>
          ))}
        </select>
        <p className={`mt-1 text-xs ${mutedText}`}>{t('hotFolder.acceptedFiles', { types: acceptedLabel })}</p>
      </div>

      {config.action === 'ocr' && (
        <div>
          <label htmlFor="hot-ocr-lang" className={labelClass}>
            {t('hotFolder.ocrLanguage')}
          </label>
          <select
            id="hot-ocr-lang"
            className={fieldClass}
            value={config.settings.ocrLanguage}
            disabled={locked}
            onChange={(e) => updateSettings({ ocrLanguage: e.target.value })}
          >
            {OCR_LANGUAGES.map((lang) => (
              <option key={lang} value={lang}>
                {OCR_LANGUAGE_NAMES[lang]}
              </option>
            ))}
          </select>
        </div>
      )}

      {config.action === 'compress' && (
        <div>
          <label htmlFor="hot-quality" className={labelClass}>
            {t('hotFolder.compressQuality')}
          </label>
          <select
            id="hot-quality"
            className={fieldClass}
            value={config.settings.compressQuality}
            disabled={locked}
            onChange={(e) => updateSettings({ compressQuality: e.target.value as HotActionSettings['compressQuality'] })}
          >
            <option value="low">{t('hotFolder.qualityLow')}</option>
            <option value="medium">{t('hotFolder.qualityMedium')}</option>
            <option value="high">{t('hotFolder.qualityHigh')}</option>
            <option value="maximum">{t('hotFolder.qualityMaximum')}</option>
          </select>
        </div>
      )}

      {config.action === 'pdfa' && (
        <div>
          <label htmlFor="hot-pdfa" className={labelClass}>
            {t('hotFolder.pdfaLevel')}
          </label>
          <select
            id="hot-pdfa"
            className={fieldClass}
            value={config.settings.pdfaLevel}
            disabled={locked}
            onChange={(e) => updateSettings({ pdfaLevel: e.target.value as HotActionSettings['pdfaLevel'] })}
          >
            <option value="1b">PDF/A-1b</option>
            <option value="2b">PDF/A-2b</option>
            <option value="3b">PDF/A-3b</option>
          </select>
        </div>
      )}

      {config.action === 'watermark' && (
        <>
          <div>
            <label htmlFor="hot-wm-text" className={labelClass}>
              {t('hotFolder.watermarkText')}
            </label>
            <input
              id="hot-wm-text"
              type="text"
              className={fieldClass}
              value={config.settings.watermarkText}
              disabled={locked}
              onChange={(e) => updateSettings({ watermarkText: e.target.value })}
            />
          </div>
          <div>
            <label htmlFor="hot-wm-opacity" className={labelClass}>
              {t('hotFolder.watermarkOpacity', { percent: Math.round(config.settings.watermarkOpacity * 100) })}
            </label>
            <input
              id="hot-wm-opacity"
              type="range"
              min={5}
              max={100}
              step={5}
              className="w-full accent-[hsl(var(--color-primary))]"
              value={Math.round(config.settings.watermarkOpacity * 100)}
              disabled={locked}
              onChange={(e) => updateSettings({ watermarkOpacity: Number(e.target.value) / 100 })}
            />
          </div>
        </>
      )}

      {config.action === 'images-to-pdf' && (
        <label className="sm:col-span-2 flex items-start gap-2 text-sm text-[hsl(var(--color-foreground))]">
          <input
            type="checkbox"
            className="mt-0.5 h-4 w-4 accent-[hsl(var(--color-primary))]"
            checked={config.settings.imagesCombine}
            disabled={locked}
            onChange={(e) => updateSettings({ imagesCombine: e.target.checked })}
          />
          <span>{t('hotFolder.imagesCombine')}</span>
        </label>
      )}

      {config.action === 'merge' && (
        <p className={`sm:col-span-2 text-sm ${mutedText}`}>{t('hotFolder.mergeHint')}</p>
      )}

      {config.action === 'workflow' && (
        <div className="sm:col-span-2">
          <label htmlFor="hot-workflow" className={labelClass}>
            {t('hotFolder.workflowLabel')}
          </label>
          {workflows.length === 0 ? (
            <p className={`text-sm ${mutedText}`}>{t('hotFolder.workflowNone')}</p>
          ) : (
            <select
              id="hot-workflow"
              className={fieldClass}
              value={config.settings.workflowId}
              disabled={locked}
              onChange={(e) => updateSettings({ workflowId: e.target.value })}
            >
              <option value="">{t('hotFolder.workflowChoose')}</option>
              {workflows.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          )}
        </div>
      )}
    </div>
  );

  const folderRow = (which: 'input' | 'output', handle: FsDirHandle | null) => (
    <div className="flex flex-col sm:flex-row sm:items-center gap-2 rounded-xl border border-[hsl(var(--color-border))] bg-[hsl(var(--color-muted))] p-3">
      <div className="flex items-center gap-3 min-w-0 flex-1">
        {which === 'input' ? (
          <FolderInput className="w-5 h-5 shrink-0 text-[hsl(var(--color-primary))]" aria-hidden="true" />
        ) : (
          <FolderOutput className="w-5 h-5 shrink-0 text-[hsl(var(--color-primary))]" aria-hidden="true" />
        )}
        <div className="min-w-0">
          <div className="text-sm font-medium text-[hsl(var(--color-foreground))]">
            {which === 'input' ? t('hotFolder.inputFolder') : t('hotFolder.outputFolder')}
          </div>
          <div className={`text-xs truncate ${mutedText}`}>{handle ? handle.name : t('hotFolder.notSelected')}</div>
        </div>
      </div>
      <Button variant="outline" size="sm" onClick={() => void pickFolder(which)} disabled={locked}>
        <FolderOpen className="w-4 h-4 mr-1.5" aria-hidden="true" />
        {handle ? t('hotFolder.changeFolder') : t('hotFolder.chooseFolder')}
      </Button>
    </div>
  );

  const canRestore = supported && ((rememberedInput && !inputDir) || (rememberedOutput && !outputDir));

  return (
    <div className={`space-y-6 ${className}`.trim()}>
      {error && (
        <div
          role="alert"
          className="flex items-start gap-2 p-4 rounded-xl bg-red-50 border border-red-200 text-red-700 text-sm dark:bg-red-950/20 dark:border-red-900 dark:text-red-300"
        >
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span className="whitespace-pre-wrap break-words">{error}</span>
        </div>
      )}

      {notice && (
        <div className="p-3 rounded-xl bg-green-50 border border-green-200 text-green-800 text-sm dark:bg-green-950/20 dark:border-green-900 dark:text-green-300">
          {notice}
        </div>
      )}

      {supported === false && (
        <div className="flex items-start gap-2 p-4 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-sm dark:bg-amber-950/20 dark:border-amber-900 dark:text-amber-200">
          <Info className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <div>
            <p className="font-medium">{t('hotFolder.unsupportedTitle')}</p>
            <p className="mt-1">{t('hotFolder.unsupportedBody')}</p>
          </div>
        </div>
      )}

      {/* Step 1: action */}
      <Card variant="default" size="lg" className="rounded-2xl">
        <h3 className="flex items-center gap-2 text-base font-semibold text-[hsl(var(--color-foreground))] mb-4">
          <Zap className="w-4 h-4 text-[hsl(var(--color-primary))]" aria-hidden="true" />
          {t('hotFolder.stepAction')}
        </h3>
        {actionOptions}
      </Card>

      {/* Step 2: folders + watch (supported browsers) */}
      {supported && (
        <Card variant="default" size="lg" className="rounded-2xl space-y-4">
          <h3 className="flex items-center gap-2 text-base font-semibold text-[hsl(var(--color-foreground))]">
            <FolderOpen className="w-4 h-4 text-[hsl(var(--color-primary))]" aria-hidden="true" />
            {t('hotFolder.stepFolders')}
          </h3>

          {canRestore && (
            <div className="flex flex-col sm:flex-row sm:items-center gap-2 rounded-xl border border-dashed border-[hsl(var(--color-border))] p-3">
              <p className={`text-sm flex-1 ${mutedText}`}>
                {t('hotFolder.restoreHint', {
                  input: rememberedInput?.name ?? '-',
                  output: rememberedOutput?.name ?? '-',
                })}
              </p>
              <Button variant="secondary" size="sm" onClick={() => void restoreFolders()}>
                <RefreshCw className="w-4 h-4 mr-1.5" aria-hidden="true" />
                {t('hotFolder.restoreButton')}
              </Button>
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {folderRow('input', inputDir)}
            {folderRow('output', outputDir)}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor="hot-interval" className={labelClass}>
                {t('hotFolder.interval')}
              </label>
              <input
                id="hot-interval"
                type="number"
                min={2}
                max={3600}
                className={fieldClass}
                value={config.intervalSec}
                disabled={locked}
                onChange={(e) => setConfig((c) => ({ ...c, intervalSec: Number(e.target.value) }))}
                onBlur={() => setConfig((c) => ({ ...c, intervalSec: clampInterval(c.intervalSec) }))}
              />
            </div>
            <div className="space-y-2 sm:pt-6">
              <label className="flex items-start gap-2 text-sm text-[hsl(var(--color-foreground))]">
                <input
                  type="checkbox"
                  className="mt-0.5 h-4 w-4 accent-[hsl(var(--color-primary))]"
                  checked={config.moveProcessed}
                  disabled={locked}
                  onChange={(e) => setConfig((c) => ({ ...c, moveProcessed: e.target.checked }))}
                />
                <span>{t('hotFolder.moveProcessed')}</span>
              </label>
              <label className="flex items-start gap-2 text-sm text-[hsl(var(--color-foreground))]">
                <input
                  type="checkbox"
                  className="mt-0.5 h-4 w-4 accent-[hsl(var(--color-primary))]"
                  checked={config.processExisting}
                  disabled={locked}
                  onChange={(e) => setConfig((c) => ({ ...c, processExisting: e.target.checked }))}
                />
                <span>{t('hotFolder.processExisting')}</span>
              </label>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            {watchState === 'idle' && (
              <Button variant="primary" onClick={() => void startWatching()} disabled={!inputDir || !outputDir}>
                <Play className="w-4 h-4 mr-1.5" aria-hidden="true" />
                {t('hotFolder.start')}
              </Button>
            )}
            {watchState === 'watching' && (
              <Button variant="secondary" onClick={pauseWatching}>
                <Pause className="w-4 h-4 mr-1.5" aria-hidden="true" />
                {t('hotFolder.pause')}
              </Button>
            )}
            {watchState === 'paused' && (
              <Button variant="primary" onClick={resumeWatching}>
                <Play className="w-4 h-4 mr-1.5" aria-hidden="true" />
                {t('hotFolder.resume')}
              </Button>
            )}
            {watchState !== 'idle' && (
              <>
                <Button variant="outline" onClick={processNow} disabled={currentFile !== null}>
                  <Zap className="w-4 h-4 mr-1.5" aria-hidden="true" />
                  {t('hotFolder.processNow')}
                </Button>
                <Button variant="ghost" onClick={stopWatching}>
                  <Square className="w-4 h-4 mr-1.5" aria-hidden="true" />
                  {t('hotFolder.stop')}
                </Button>
              </>
            )}
            {watchState === 'idle' && (
              <Button variant="ghost" size="sm" onClick={forgetProcessed}>
                <Trash2 className="w-4 h-4 mr-1.5" aria-hidden="true" />
                {t('hotFolder.forgetProcessed')}
              </Button>
            )}
          </div>

          {watchState !== 'idle' && (
            <div
              className={`flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl px-3 py-2 text-sm ${
                watchState === 'watching'
                  ? 'bg-green-50 text-green-800 border border-green-200 dark:bg-green-950/20 dark:text-green-300 dark:border-green-900'
                  : 'bg-amber-50 text-amber-900 border border-amber-200 dark:bg-amber-950/20 dark:text-amber-200 dark:border-amber-900'
              }`}
              aria-live="polite"
            >
              <span className="inline-flex items-center gap-1.5 font-medium">
                <Activity className={`w-4 h-4 ${watchState === 'watching' ? 'animate-pulse' : ''}`} aria-hidden="true" />
                {watchState === 'watching' ? t('hotFolder.statusWatching') : t('hotFolder.statusPaused')}
              </span>
              {currentFile && (
                <span className="truncate max-w-full">
                  {t('hotFolder.statusProcessing', { file: currentFile, percent: Math.round(currentProgress) })}
                </span>
              )}
              {!currentFile && lastPoll && <span>{t('hotFolder.lastCheck', { time: formatTime(lastPoll) })}</span>}
            </div>
          )}
          <p className={`text-xs ${mutedText}`}>{t('hotFolder.keepOpenHint')}</p>
        </Card>
      )}

      {/* Manual batch (always available; the only mode where folders cannot be watched) */}
      {supported !== null && (
        <Card variant="default" size="lg" className="rounded-2xl space-y-4">
          <h3 className="flex items-center gap-2 text-base font-semibold text-[hsl(var(--color-foreground))]">
            <Zap className="w-4 h-4 text-[hsl(var(--color-primary))]" aria-hidden="true" />
            {t('hotFolder.manualTitle')}
          </h3>
          <p className={`text-sm ${mutedText}`}>{t('hotFolder.manualDescription')}</p>
          <FileUploader
            accept={uploaderAccept}
            multiple
            maxFiles={200}
            onFilesSelected={(files) => {
              setManualFiles(files);
              setManualZip(null);
              setManualStatus('idle');
              setError(null);
            }}
            onError={setError}
            disabled={manualStatus === 'processing'}
            label={t('hotFolder.manualUploadLabel')}
            description={t('hotFolder.acceptedFiles', { types: acceptedLabel })}
          />
          {manualFiles.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="primary"
                onClick={() => void runManualBatch()}
                disabled={manualStatus === 'processing'}
                loading={manualStatus === 'processing'}
              >
                {t('hotFolder.manualRun', { count: manualFiles.length })}
              </Button>
              <Button
                variant="ghost"
                onClick={() => {
                  setManualFiles([]);
                  setManualZip(null);
                  setManualStatus('idle');
                }}
                disabled={manualStatus === 'processing'}
              >
                {t('hotFolder.clear')}
              </Button>
            </div>
          )}
          {manualStatus === 'processing' && (
            <ProcessingProgress progress={manualProgress} status={manualStatus} message={manualMessage} />
          )}
          {manualZip && (
            <DownloadButton file={manualZip} filename="hot-folder-results.zip" label={t('hotFolder.downloadZip')} showFileSize />
          )}
        </Card>
      )}

      {/* Counters + log */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Stat
          icon={<CheckCircle2 className="w-5 h-5 text-green-600" aria-hidden="true" />}
          label={t('hotFolder.counterProcessed')}
          value={counters.processed}
        />
        <Stat
          icon={<XCircle className="w-5 h-5 text-red-600" aria-hidden="true" />}
          label={t('hotFolder.counterFailed')}
          value={counters.failed}
        />
        <Stat
          icon={<Clock className="w-5 h-5 text-amber-600" aria-hidden="true" />}
          label={t('hotFolder.counterWaiting')}
          value={counters.waiting}
        />
        <Stat
          icon={<FolderOutput className="w-5 h-5 text-[hsl(var(--color-primary))]" aria-hidden="true" />}
          label={t('hotFolder.counterOutputs')}
          value={counters.outputs}
        />
      </div>

      <Card variant="default" size="lg" className="rounded-2xl">
        <div className="flex items-center justify-between gap-2 mb-3">
          <h3 className="flex items-center gap-2 text-base font-semibold text-[hsl(var(--color-foreground))]">
            <Activity className="w-4 h-4 text-[hsl(var(--color-primary))]" aria-hidden="true" />
            {t('hotFolder.logTitle')}
          </h3>
          {log.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                engineRef.current?.clearLog();
                setLog([]);
              }}
            >
              {t('hotFolder.clearLog')}
            </Button>
          )}
        </div>
        {log.length === 0 ? (
          <p className={`text-sm ${mutedText}`}>{t('hotFolder.logEmpty')}</p>
        ) : (
          <div className="overflow-x-auto -mx-2 sm:mx-0">
            <table className="min-w-full text-sm">
              <thead>
                <tr className={`text-left text-xs uppercase tracking-wide ${mutedText}`}>
                  <th className="px-2 py-2 font-medium">{t('hotFolder.colTime')}</th>
                  <th className="px-2 py-2 font-medium">{t('hotFolder.colFile')}</th>
                  <th className="px-2 py-2 font-medium hidden sm:table-cell">{t('hotFolder.colAction')}</th>
                  <th className="px-2 py-2 font-medium">{t('hotFolder.colResult')}</th>
                  <th className="px-2 py-2 font-medium hidden sm:table-cell">{t('hotFolder.colDuration')}</th>
                </tr>
              </thead>
              <tbody>
                {log.slice(0, 200).map((entry) => (
                  <tr key={entry.id} className="border-t border-[hsl(var(--color-border))] align-top">
                    <td className={`px-2 py-2 whitespace-nowrap ${mutedText}`}>{formatTime(entry.time)}</td>
                    <td className="px-2 py-2 max-w-[11rem] sm:max-w-xs break-words text-[hsl(var(--color-foreground))]">
                      {entry.file}
                      <div className={`sm:hidden text-xs ${mutedText}`}>
                        {entry.action} · {formatDuration(entry.durationMs)}
                      </div>
                    </td>
                    <td className="px-2 py-2 hidden sm:table-cell text-[hsl(var(--color-foreground))]">{entry.action}</td>
                    <td className="px-2 py-2 max-w-[12rem] sm:max-w-sm break-words">
                      {entry.status === 'success' ? (
                        <span className="inline-flex items-start gap-1 text-green-700 dark:text-green-400">
                          <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                          <span>{entry.outputs.join(', ') || t('hotFolder.resultOk')}</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-start gap-1 text-red-700 dark:text-red-400">
                          <XCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                          <span>{entry.error || t('hotFolder.resultFailed')}</span>
                        </span>
                      )}
                      {entry.status === 'success' && entry.error && (
                        <div className="text-xs text-amber-700 dark:text-amber-400 mt-0.5">{entry.error}</div>
                      )}
                    </td>
                    <td className={`px-2 py-2 hidden sm:table-cell whitespace-nowrap ${mutedText}`}>
                      {formatDuration(entry.durationMs)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}

export default HotFolderTool;

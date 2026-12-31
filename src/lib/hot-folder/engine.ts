/**
 * Hot Folder engine
 *
 * Pure, UI-free logic for watched-folder automation: file stability tracking,
 * processed-set bookkeeping, collision-safe output naming and serial queueing.
 * The file system is abstracted behind {@link HotFolderFileSystem} so the same
 * engine drives the File System Access API in the browser / WebView2 and an
 * in-memory fake in tests.
 */

export interface HotFileInfo {
  name: string;
  size: number;
  lastModified: number;
}

export interface HotOutputFile {
  name: string;
  blob: Blob;
}

/** Minimal file system surface the engine needs. */
export interface HotFolderFileSystem {
  /** Files directly inside the input folder (no sub-folders). */
  listInput(): Promise<HotFileInfo[]>;
  /** Read one input file. */
  readInput(name: string): Promise<File>;
  /** Whether a file with this name already exists in the output folder. */
  outputExists(name: string): Promise<boolean>;
  /** Write a result into the output folder. */
  writeOutput(name: string, data: Blob): Promise<void>;
  /** Move a processed original into the "processed" sub-folder of the input folder. */
  moveToProcessed(name: string): Promise<void>;
}

export interface HotActionContext {
  onProgress?: (percent: number, message?: string) => void;
}

/**
 * An action receives one file (per-file actions) or every file that became
 * ready in the same polling cycle (batch actions) and returns the results.
 */
export type HotActionRunner = (files: File[], ctx: HotActionContext) => Promise<HotOutputFile[]>;

export interface HotFolderEngineOptions {
  fs: HotFolderFileSystem;
  run: HotActionRunner;
  /** Label stored in log entries. */
  actionLabel?: string;
  /** Process all ready files of one cycle in a single action call. */
  batch?: boolean;
  /** Only files for which this returns true are considered. */
  accept?: (name: string) => boolean;
  /** Move originals into the "processed" sub-folder after success. */
  moveProcessed?: boolean;
  /** Polls a file must be seen unchanged before processing (default 2). */
  stablePolls?: number;
  /** Fingerprints already processed (restored from storage). */
  processed?: Iterable<string>;
  /** Maximum log entries kept (default 500). */
  maxLogEntries?: number;
  now?: () => number;
  onLog?: (entry: HotLogEntry) => void;
  onProgress?: (file: string, percent: number, message?: string) => void;
}

export type HotLogStatus = 'success' | 'error';

export interface HotLogEntry {
  id: number;
  time: number;
  file: string;
  action: string;
  status: HotLogStatus;
  outputs: string[];
  durationMs: number;
  error?: string;
}

export interface HotCounters {
  processed: number;
  failed: number;
  outputs: number;
  /** Files seen but not yet stable. */
  waiting: number;
  polls: number;
}

export interface HotPollResult {
  /** True when the poll was skipped because another one was still running. */
  skipped: boolean;
  processed: string[];
  failed: string[];
  waiting: string[];
}

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

/** Identity of a file version: same name + size + mtime = same file. */
export function fingerprint(info: HotFileInfo): string {
  return `${info.name}|${info.size}|${info.lastModified}`;
}

export function splitName(name: string): { stem: string; ext: string } {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return { stem: name, ext: '' };
  return { stem: name.slice(0, dot), ext: name.slice(dot) };
}

/** Characters that are illegal in file names on Windows / Android. */
export function sanitizeFileName(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  return cleaned || 'output';
}

/**
 * Build an output file name from the original name, an optional suffix and
 * an optional new extension. `report.pdf` + `_ocr` -> `report_ocr.pdf`.
 */
export function buildOutputName(inputName: string, suffix = '', ext?: string): string {
  const parts = splitName(inputName);
  const outExt = ext === undefined ? parts.ext : ext ? (ext.startsWith('.') ? ext : `.${ext}`) : '';
  return sanitizeFileName(`${parts.stem}${suffix}`) + outExt;
}

/**
 * Return `name` if free, otherwise `stem (1).ext`, `stem (2).ext`, ...
 * `exists` may be async (file system) or sync (in-memory set).
 */
export async function uniqueName(
  name: string,
  exists: (candidate: string) => boolean | Promise<boolean>,
  maxAttempts = 10000
): Promise<string> {
  if (!(await exists(name))) return name;
  const { stem, ext } = splitName(name);
  for (let i = 1; i <= maxAttempts; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!(await exists(candidate))) return candidate;
  }
  throw new Error(`Could not find a free file name for "${name}"`);
}

/** Case-insensitive extension filter factory. An empty list accepts everything. */
export function extensionFilter(extensions: readonly string[]): (name: string) => boolean {
  const set = new Set(extensions.map((e) => e.toLowerCase().replace(/^\./, '')));
  if (set.size === 0) return () => true;
  return (name) => {
    const ext = splitName(name).ext.slice(1).toLowerCase();
    return set.has(ext);
  };
}

/**
 * Tracks whether files have stopped changing. A file is "stable" once it has
 * been observed with the same size and mtime in `requiredPolls` consecutive
 * polls (a scanner or a network copy may still be writing it otherwise).
 */
export class StabilityTracker {
  private seen = new Map<string, { size: number; lastModified: number; count: number }>();

  constructor(private readonly requiredPolls = 2) {}

  /** Record one observation; returns true when the file is stable. */
  observe(info: HotFileInfo): boolean {
    const prev = this.seen.get(info.name);
    if (prev && prev.size === info.size && prev.lastModified === info.lastModified) {
      prev.count += 1;
    } else {
      this.seen.set(info.name, { size: info.size, lastModified: info.lastModified, count: 1 });
    }
    const entry = this.seen.get(info.name)!;
    // Zero-byte files are placeholders created before the data is written.
    return info.size > 0 && entry.count >= this.requiredPolls;
  }

  /** Forget files that are no longer present. */
  retain(names: Iterable<string>): void {
    const keep = new Set(names);
    for (const key of Array.from(this.seen.keys())) {
      if (!keep.has(key)) this.seen.delete(key);
    }
  }

  forget(name: string): void {
    this.seen.delete(name);
  }

  clear(): void {
    this.seen.clear();
  }
}

/* ------------------------------------------------------------------ */
/* Engine                                                              */
/* ------------------------------------------------------------------ */

export class HotFolderEngine {
  private readonly fs: HotFolderFileSystem;
  private readonly run: HotActionRunner;
  private readonly actionLabel: string;
  private readonly batch: boolean;
  private readonly accept: (name: string) => boolean;
  private readonly moveProcessed: boolean;
  private readonly maxLogEntries: number;
  private readonly now: () => number;
  private readonly onLog?: (entry: HotLogEntry) => void;
  private readonly onProgress?: HotFolderEngineOptions['onProgress'];

  private readonly stability: StabilityTracker;
  private readonly processedSet: Set<string>;
  private readonly failedSet = new Set<string>();
  /** Output names reserved during the current poll (not yet visible on disk). */
  private readonly reserved = new Set<string>();
  private log: HotLogEntry[] = [];
  private nextLogId = 1;
  private busy = false;
  private counters: HotCounters = { processed: 0, failed: 0, outputs: 0, waiting: 0, polls: 0 };

  constructor(options: HotFolderEngineOptions) {
    this.fs = options.fs;
    this.run = options.run;
    this.actionLabel = options.actionLabel ?? 'action';
    this.batch = options.batch ?? false;
    this.accept = options.accept ?? (() => true);
    this.moveProcessed = options.moveProcessed ?? false;
    this.maxLogEntries = options.maxLogEntries ?? 500;
    this.now = options.now ?? (() => Date.now());
    this.onLog = options.onLog;
    this.onProgress = options.onProgress;
    this.stability = new StabilityTracker(options.stablePolls ?? 2);
    this.processedSet = new Set(options.processed ?? []);
  }

  get isBusy(): boolean {
    return this.busy;
  }

  getCounters(): HotCounters {
    return { ...this.counters };
  }

  getLog(): HotLogEntry[] {
    return [...this.log];
  }

  clearLog(): void {
    this.log = [];
  }

  /** Fingerprints of processed files, for persistence. */
  getProcessed(): string[] {
    return Array.from(this.processedSet);
  }

  /** Let files that failed earlier be tried again on the next poll. */
  retryFailed(): void {
    this.failedSet.clear();
  }

  /**
   * Remember every file currently in the input folder as already handled, so
   * that only files arriving afterwards are processed. Returns how many were marked.
   */
  async markExistingAsProcessed(): Promise<number> {
    const files = (await this.fs.listInput()).filter((f) => this.accept(f.name));
    let marked = 0;
    for (const f of files) {
      const fp = fingerprint(f);
      if (!this.processedSet.has(fp)) {
        this.processedSet.add(fp);
        marked++;
      }
    }
    return marked;
  }

  /**
   * One polling cycle. With `force`, files are processed without waiting for
   * the stability check ("process existing files now").
   */
  async poll(opts: { force?: boolean } = {}): Promise<HotPollResult> {
    const result: HotPollResult = { skipped: false, processed: [], failed: [], waiting: [] };
    if (this.busy) {
      result.skipped = true;
      return result;
    }
    this.busy = true;
    try {
      this.counters.polls += 1;
      const listed = (await this.fs.listInput()).filter((f) => this.accept(f.name));
      listed.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      this.stability.retain(listed.map((f) => f.name));

      const ready: HotFileInfo[] = [];
      for (const info of listed) {
        const fp = fingerprint(info);
        if (this.processedSet.has(fp) || this.failedSet.has(fp)) continue;
        const stable = this.stability.observe(info);
        if (stable || (opts.force && info.size > 0)) {
          ready.push(info);
        } else {
          result.waiting.push(info.name);
        }
      }
      this.counters.waiting = result.waiting.length;

      if (ready.length > 0) {
        this.reserved.clear();
        if (this.batch) {
          await this.processGroup(ready, result);
        } else {
          for (const info of ready) {
            await this.processGroup([info], result);
          }
        }
      }
      return result;
    } finally {
      this.busy = false;
    }
  }

  private async processGroup(group: HotFileInfo[], result: HotPollResult): Promise<void> {
    const started = this.now();
    const label = group.length === 1 ? group[0].name : `${group[0].name} (+${group.length - 1})`;
    const outputs: string[] = [];
    try {
      const files: File[] = [];
      const verified: HotFileInfo[] = [];
      for (const info of group) {
        const file = await this.fs.readInput(info.name);
        // The file changed between listing and reading: leave it for a later poll.
        if (file.size !== info.size) {
          this.stability.forget(info.name);
          result.waiting.push(info.name);
          continue;
        }
        files.push(file);
        verified.push(info);
      }
      if (files.length === 0) return;
      group = verified;

      const produced = await this.run(files, {
        onProgress: (percent, message) => this.onProgress?.(label, percent, message),
      });
      if (produced.length === 0) {
        throw new Error('The action produced no output');
      }
      for (const out of produced) {
        const name = await uniqueName(
          sanitizeFileName(out.name),
          async (candidate) => this.reserved.has(candidate.toLowerCase()) || (await this.fs.outputExists(candidate))
        );
        this.reserved.add(name.toLowerCase());
        await this.fs.writeOutput(name, out.blob);
        outputs.push(name);
      }

      for (const info of group) {
        this.processedSet.add(fingerprint(info));
        this.stability.forget(info.name);
        result.processed.push(info.name);
      }
      this.counters.processed += group.length;
      this.counters.outputs += outputs.length;

      let moveError: string | undefined;
      if (this.moveProcessed) {
        for (const info of group) {
          try {
            await this.fs.moveToProcessed(info.name);
          } catch (err) {
            moveError = `Processed, but the original could not be moved: ${errorMessage(err)}`;
          }
        }
      }
      this.addLog({ file: label, status: 'success', outputs, durationMs: this.now() - started, error: moveError });
    } catch (err) {
      for (const info of group) {
        this.failedSet.add(fingerprint(info));
        result.failed.push(info.name);
      }
      this.counters.failed += group.length;
      this.addLog({
        file: label,
        status: 'error',
        outputs,
        durationMs: this.now() - started,
        error: errorMessage(err),
      });
    }
  }

  private addLog(partial: Omit<HotLogEntry, 'id' | 'time' | 'action'>): void {
    const entry: HotLogEntry = {
      id: this.nextLogId++,
      time: this.now(),
      action: this.actionLabel,
      ...partial,
    };
    this.log.unshift(entry);
    if (this.log.length > this.maxLogEntries) this.log.length = this.maxLogEntries;
    this.onLog?.(entry);
  }
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  return typeof err === 'string' ? err : 'Unknown error';
}

/* ------------------------------------------------------------------ */
/* In-memory file system (tests, and the manual batch fallback)        */
/* ------------------------------------------------------------------ */

export class MemoryHotFolderFS implements HotFolderFileSystem {
  readonly input = new Map<string, File>();
  readonly output = new Map<string, Blob>();
  readonly processed = new Map<string, File>();

  addInput(file: File): void {
    this.input.set(file.name, file);
  }

  async listInput(): Promise<HotFileInfo[]> {
    return Array.from(this.input.values()).map((f) => ({
      name: f.name,
      size: f.size,
      lastModified: f.lastModified,
    }));
  }

  async readInput(name: string): Promise<File> {
    const file = this.input.get(name);
    if (!file) throw new Error(`File not found: ${name}`);
    return file;
  }

  async outputExists(name: string): Promise<boolean> {
    const lower = name.toLowerCase();
    for (const key of this.output.keys()) {
      if (key.toLowerCase() === lower) return true;
    }
    return false;
  }

  async writeOutput(name: string, data: Blob): Promise<void> {
    this.output.set(name, data);
  }

  async moveToProcessed(name: string): Promise<void> {
    const file = this.input.get(name);
    if (!file) throw new Error(`File not found: ${name}`);
    this.processed.set(name, file);
    this.input.delete(name);
  }
}

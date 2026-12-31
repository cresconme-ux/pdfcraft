import { describe, it, expect, vi } from 'vitest';
import {
  HotFolderEngine,
  MemoryHotFolderFS,
  StabilityTracker,
  buildOutputName,
  extensionFilter,
  fingerprint,
  sanitizeFileName,
  splitName,
  uniqueName,
  type HotActionRunner,
} from '@/lib/hot-folder/engine';

function makeFile(name: string, content = 'data', lastModified = 1000): File {
  return new File([content], name, { type: 'application/pdf', lastModified });
}

/** Action that copies each input to `<stem>_out.pdf`. */
const copyAction: HotActionRunner = async (files) =>
  files.map((f) => ({ name: buildOutputName(f.name, '_out'), blob: new Blob([`out:${f.name}`]) }));

describe('hot-folder helpers', () => {
  it('splits names and builds output names', () => {
    expect(splitName('a.b.pdf')).toEqual({ stem: 'a.b', ext: '.pdf' });
    expect(splitName('noext')).toEqual({ stem: 'noext', ext: '' });
    expect(splitName('.hidden')).toEqual({ stem: '.hidden', ext: '' });
    expect(buildOutputName('scan.pdf', '_ocr')).toBe('scan_ocr.pdf');
    expect(buildOutputName('photo.JPG', '', '.pdf')).toBe('photo.pdf');
    expect(buildOutputName('photo.jpg', '_x', 'pdf')).toBe('photo_x.pdf');
  });

  it('sanitizes illegal characters', () => {
    expect(sanitizeFileName('a/b:c*?.pdf')).toBe('a_b_c__.pdf');
    expect(sanitizeFileName('   ')).toBe('output');
    expect(sanitizeFileName('name. ')).toBe('name');
  });

  it('finds a free name with numeric suffixes', async () => {
    const taken = new Set(['r.pdf', 'r (1).pdf']);
    expect(await uniqueName('free.pdf', (n) => taken.has(n))).toBe('free.pdf');
    expect(await uniqueName('r.pdf', (n) => taken.has(n))).toBe('r (2).pdf');
    expect(await uniqueName('r.pdf', async (n) => taken.has(n))).toBe('r (2).pdf');
    await expect(uniqueName('r.pdf', () => true, 3)).rejects.toThrow(/free file name/);
  });

  it('filters by extension, case-insensitively', () => {
    const pdfOnly = extensionFilter(['pdf']);
    expect(pdfOnly('A.PDF')).toBe(true);
    expect(pdfOnly('a.png')).toBe(false);
    expect(pdfOnly('pdf')).toBe(false);
    expect(extensionFilter([])('anything.xyz')).toBe(true);
  });

  it('fingerprints by name, size and mtime', () => {
    const a = { name: 'a.pdf', size: 10, lastModified: 5 };
    expect(fingerprint(a)).toBe(fingerprint({ ...a }));
    expect(fingerprint(a)).not.toBe(fingerprint({ ...a, size: 11 }));
    expect(fingerprint(a)).not.toBe(fingerprint({ ...a, lastModified: 6 }));
  });
});

describe('StabilityTracker', () => {
  it('requires two identical observations', () => {
    const tracker = new StabilityTracker();
    const info = { name: 'a.pdf', size: 10, lastModified: 1 };
    expect(tracker.observe(info)).toBe(false);
    expect(tracker.observe(info)).toBe(true);
  });

  it('resets when the size or mtime changes', () => {
    const tracker = new StabilityTracker();
    expect(tracker.observe({ name: 'a.pdf', size: 10, lastModified: 1 })).toBe(false);
    expect(tracker.observe({ name: 'a.pdf', size: 20, lastModified: 1 })).toBe(false);
    expect(tracker.observe({ name: 'a.pdf', size: 20, lastModified: 2 })).toBe(false);
    expect(tracker.observe({ name: 'a.pdf', size: 20, lastModified: 2 })).toBe(true);
  });

  it('never treats an empty file as stable', () => {
    const tracker = new StabilityTracker();
    const empty = { name: 'a.pdf', size: 0, lastModified: 1 };
    tracker.observe(empty);
    expect(tracker.observe(empty)).toBe(false);
  });

  it('forgets files that disappeared', () => {
    const tracker = new StabilityTracker();
    const info = { name: 'a.pdf', size: 10, lastModified: 1 };
    tracker.observe(info);
    tracker.retain([]);
    expect(tracker.observe(info)).toBe(false);
  });

  it('honours a custom number of polls', () => {
    const tracker = new StabilityTracker(3);
    const info = { name: 'a.pdf', size: 10, lastModified: 1 };
    expect(tracker.observe(info)).toBe(false);
    expect(tracker.observe(info)).toBe(false);
    expect(tracker.observe(info)).toBe(true);
  });
});

describe('HotFolderEngine', () => {
  it('waits until a file is stable across two polls, then processes it once', async () => {
    const fs = new MemoryHotFolderFS();
    const run = vi.fn(copyAction);
    const engine = new HotFolderEngine({ fs, run });

    fs.addInput(makeFile('a.pdf', 'part'));
    let r = await engine.poll();
    expect(r.waiting).toEqual(['a.pdf']);
    expect(run).not.toHaveBeenCalled();

    // still growing
    fs.addInput(makeFile('a.pdf', 'part+more', 2000));
    r = await engine.poll();
    expect(r.waiting).toEqual(['a.pdf']);
    expect(engine.getCounters().waiting).toBe(1);

    r = await engine.poll();
    expect(r.processed).toEqual(['a.pdf']);
    expect(run).toHaveBeenCalledTimes(1);
    expect(Array.from(fs.output.keys())).toEqual(['a_out.pdf']);

    // left in place: remembered, not processed again
    r = await engine.poll();
    expect(r.processed).toEqual([]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(engine.getCounters()).toMatchObject({ processed: 1, failed: 0, outputs: 1, waiting: 0, polls: 4 });
  });

  it('re-processes a file whose content changed after processing', async () => {
    const fs = new MemoryHotFolderFS();
    const run = vi.fn(copyAction);
    const engine = new HotFolderEngine({ fs, run });
    fs.addInput(makeFile('a.pdf', 'v1'));
    await engine.poll({ force: true });
    fs.addInput(makeFile('a.pdf', 'version2', 5000));
    await engine.poll();
    await engine.poll();
    expect(run).toHaveBeenCalledTimes(2);
    expect(Array.from(fs.output.keys())).toEqual(['a_out.pdf', 'a_out (1).pdf']);
  });

  it('moves originals to the processed folder when configured', async () => {
    const fs = new MemoryHotFolderFS();
    const engine = new HotFolderEngine({ fs, run: copyAction, moveProcessed: true });
    fs.addInput(makeFile('a.pdf'));
    await engine.poll({ force: true });
    expect(fs.input.size).toBe(0);
    expect(fs.processed.has('a.pdf')).toBe(true);
    expect(engine.getLog()[0]).toMatchObject({ status: 'success', file: 'a.pdf', outputs: ['a_out.pdf'] });
  });

  it('keeps the result and logs a warning when the move fails', async () => {
    const fs = new MemoryHotFolderFS();
    fs.moveToProcessed = async () => {
      throw new Error('locked');
    };
    const engine = new HotFolderEngine({ fs, run: copyAction, moveProcessed: true });
    fs.addInput(makeFile('a.pdf'));
    const r = await engine.poll({ force: true });
    expect(r.processed).toEqual(['a.pdf']);
    const entry = engine.getLog()[0];
    expect(entry.status).toBe('success');
    expect(entry.error).toMatch(/locked/);
    // and it is not processed again although it is still in the folder
    expect((await engine.poll({ force: true })).processed).toEqual([]);
  });

  it('adds collision suffixes instead of overwriting outputs', async () => {
    const fs = new MemoryHotFolderFS();
    fs.output.set('same.pdf', new Blob(['old']));
    const run: HotActionRunner = async (files) => files.map(() => ({ name: 'same.pdf', blob: new Blob(['new']) }));
    const engine = new HotFolderEngine({ fs, run });
    fs.addInput(makeFile('a.pdf'));
    fs.addInput(makeFile('b.pdf'));
    await engine.poll({ force: true });
    expect(Array.from(fs.output.keys()).sort()).toEqual(['same (1).pdf', 'same (2).pdf', 'same.pdf']);
    expect(await (fs.output.get('same.pdf') as Blob).size).toBe(3);
  });

  it('gives distinct names to several outputs of one action', async () => {
    const fs = new MemoryHotFolderFS();
    const run: HotActionRunner = async () => [
      { name: 'x.pdf', blob: new Blob(['1']) },
      { name: 'x.pdf', blob: new Blob(['2']) },
    ];
    const engine = new HotFolderEngine({ fs, run });
    fs.addInput(makeFile('a.pdf'));
    await engine.poll({ force: true });
    expect(Array.from(fs.output.keys())).toEqual(['x.pdf', 'x (1).pdf']);
    expect(engine.getCounters().outputs).toBe(2);
  });

  it('records failures, does not retry them every poll, and retries on request', async () => {
    const fs = new MemoryHotFolderFS();
    let fail = true;
    const run = vi.fn<HotActionRunner>(async (files) => {
      if (fail) throw new Error('corrupt PDF');
      return copyAction(files, {});
    });
    const engine = new HotFolderEngine({ fs, run, actionLabel: 'Compress', now: () => 42 });
    fs.addInput(makeFile('bad.pdf'));
    fs.addInput(makeFile('other.pdf'));

    const r = await engine.poll({ force: true });
    expect(r.failed).toEqual(['bad.pdf', 'other.pdf']);
    expect(engine.getLog()).toHaveLength(2);
    expect(engine.getLog()[0]).toMatchObject({ status: 'error', error: 'corrupt PDF', action: 'Compress', time: 42 });
    expect(engine.getCounters().failed).toBe(2);

    await engine.poll({ force: true });
    expect(run).toHaveBeenCalledTimes(2);

    fail = false;
    engine.retryFailed();
    const again = await engine.poll({ force: true });
    expect(again.processed).toEqual(['bad.pdf', 'other.pdf']);
  });

  it('one failing file does not stop the others', async () => {
    const fs = new MemoryHotFolderFS();
    const run: HotActionRunner = async (files) => {
      if (files[0].name === 'bad.pdf') throw new Error('boom');
      return copyAction(files, {});
    };
    const engine = new HotFolderEngine({ fs, run });
    fs.addInput(makeFile('bad.pdf'));
    fs.addInput(makeFile('good.pdf'));
    const r = await engine.poll({ force: true });
    expect(r.failed).toEqual(['bad.pdf']);
    expect(r.processed).toEqual(['good.pdf']);
  });

  it('treats an action that returns nothing as a failure', async () => {
    const fs = new MemoryHotFolderFS();
    const engine = new HotFolderEngine({ fs, run: async () => [] });
    fs.addInput(makeFile('a.pdf'));
    const r = await engine.poll({ force: true });
    expect(r.failed).toEqual(['a.pdf']);
    expect(engine.getLog()[0].error).toMatch(/no output/);
  });

  it('batch mode hands all ready files of a cycle to one action call', async () => {
    const fs = new MemoryHotFolderFS();
    const run = vi.fn<HotActionRunner>(async (files) => [
      { name: 'merged.pdf', blob: new Blob([files.map((f) => f.name).join('+')]) },
    ]);
    const engine = new HotFolderEngine({ fs, run, batch: true, moveProcessed: true });
    fs.addInput(makeFile('2.pdf'));
    fs.addInput(makeFile('10.pdf'));
    fs.addInput(makeFile('1.pdf'));
    await engine.poll();
    const r = await engine.poll();
    expect(run).toHaveBeenCalledTimes(1);
    // natural (numeric) order
    expect(run.mock.calls[0][0].map((f) => f.name)).toEqual(['1.pdf', '2.pdf', '10.pdf']);
    expect(r.processed).toHaveLength(3);
    expect(fs.processed.size).toBe(3);
    expect(engine.getLog()).toHaveLength(1);
    expect(engine.getLog()[0].file).toBe('1.pdf (+2)');
  });

  it('ignores files rejected by the accept filter', async () => {
    const fs = new MemoryHotFolderFS();
    const run = vi.fn(copyAction);
    const engine = new HotFolderEngine({ fs, run, accept: extensionFilter(['pdf']) });
    fs.addInput(makeFile('notes.txt'));
    fs.addInput(makeFile('a.pdf'));
    const r = await engine.poll({ force: true });
    expect(r.processed).toEqual(['a.pdf']);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('markExistingAsProcessed skips what was already there', async () => {
    const fs = new MemoryHotFolderFS();
    const run = vi.fn(copyAction);
    const engine = new HotFolderEngine({ fs, run });
    fs.addInput(makeFile('old.pdf'));
    expect(await engine.markExistingAsProcessed()).toBe(1);
    fs.addInput(makeFile('new.pdf'));
    const r = await engine.poll({ force: true });
    expect(r.processed).toEqual(['new.pdf']);
  });

  it('restores the processed set from persisted fingerprints', async () => {
    const fs = new MemoryHotFolderFS();
    const file = makeFile('a.pdf');
    fs.addInput(file);
    const first = new HotFolderEngine({ fs, run: copyAction });
    await first.poll({ force: true });
    const saved = first.getProcessed();
    expect(saved).toEqual([fingerprint({ name: 'a.pdf', size: file.size, lastModified: 1000 })]);

    const run = vi.fn(copyAction);
    const second = new HotFolderEngine({ fs, run, processed: saved });
    await second.poll({ force: true });
    expect(run).not.toHaveBeenCalled();
  });

  it('skips a poll while another one is still running', async () => {
    const fs = new MemoryHotFolderFS();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const run = vi.fn<HotActionRunner>(async (files) => {
      await gate;
      return copyAction(files, {});
    });
    const engine = new HotFolderEngine({ fs, run });
    fs.addInput(makeFile('a.pdf'));
    const first = engine.poll({ force: true });
    await Promise.resolve();
    const second = await engine.poll({ force: true });
    expect(second.skipped).toBe(true);
    expect(engine.isBusy).toBe(true);
    release();
    expect((await first).processed).toEqual(['a.pdf']);
    expect(engine.isBusy).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('defers a file that changed between listing and reading', async () => {
    const fs = new MemoryHotFolderFS();
    const run = vi.fn(copyAction);
    const engine = new HotFolderEngine({ fs, run });
    fs.addInput(makeFile('a.pdf', 'short'));
    fs.readInput = async () => makeFile('a.pdf', 'much longer content');
    const r = await engine.poll({ force: true });
    expect(r.waiting).toEqual(['a.pdf']);
    expect(run).not.toHaveBeenCalled();
    expect(engine.getLog()).toHaveLength(0);
  });

  it('reports progress and log entries through callbacks and caps the log', async () => {
    const fs = new MemoryHotFolderFS();
    const onLog = vi.fn();
    const onProgress = vi.fn();
    const run: HotActionRunner = async (files, ctx) => {
      ctx.onProgress?.(50, 'half');
      return copyAction(files, ctx);
    };
    const engine = new HotFolderEngine({ fs, run, onLog, onProgress, maxLogEntries: 2 });
    for (const n of ['a.pdf', 'b.pdf', 'c.pdf']) fs.addInput(makeFile(n));
    await engine.poll({ force: true });
    expect(onLog).toHaveBeenCalledTimes(3);
    expect(onProgress).toHaveBeenCalledWith('a.pdf', 50, 'half');
    expect(engine.getLog().map((e) => e.file)).toEqual(['c.pdf', 'b.pdf']);
    engine.clearLog();
    expect(engine.getLog()).toEqual([]);
  });
});

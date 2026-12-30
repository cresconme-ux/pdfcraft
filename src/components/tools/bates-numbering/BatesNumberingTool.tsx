'use client';

import React, { useCallback, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { FileUploader } from '../FileUploader';
import { ProcessingProgress, ProcessingStatus } from '../ProcessingProgress';
import { DownloadButton } from '../DownloadButton';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import {
  applyBatesNumbering,
  formatBatesNumber,
  parseBatesPageRange,
  planBatesSequence,
  BATES_POSITIONS,
  BATES_MIN_DIGITS,
  BATES_MAX_DIGITS,
  type BatesIndexEntry,
  type BatesPosition,
} from '@/lib/pdf/processors/bates-numbering';
import { loadPdfLib } from '@/lib/pdf/loader';
import { ArrowDown, ArrowUp, FileText, Hash, Plus, RefreshCw, Trash2 } from 'lucide-react';

export interface BatesNumberingToolProps {
  className?: string;
}

interface BatesFileItem {
  id: string;
  file: File;
  /** null while counting, -1 when the file could not be read */
  pageCount: number | null;
  range: string;
}

const MM_TO_PT = 72 / 25.4;
const inputClass =
  'w-full px-3 py-2 text-sm rounded-lg border border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] text-[hsl(var(--color-foreground))] focus:outline-none focus:ring-2 focus:ring-[hsl(var(--color-ring))] disabled:opacity-60';
const labelClass = 'block text-sm font-medium text-[hsl(var(--color-foreground))] mb-1';
const hintClass = 'text-xs text-[hsl(var(--color-muted-foreground))] mt-1';

let nextId = 0;

export function BatesNumberingTool({ className = '' }: BatesNumberingToolProps) {
  const t = useTranslations('common');

  const [items, setItems] = useState<BatesFileItem[]>([]);
  const [prefix, setPrefix] = useState('');
  const [suffix, setSuffix] = useState('');
  const [digits, setDigits] = useState(6);
  const [startNumber, setStartNumber] = useState(1);
  const [increment, setIncrement] = useState(1);
  const [continuous, setContinuous] = useState(true);
  const [position, setPosition] = useState<BatesPosition>('bottom-right');
  const [marginXmm, setMarginXmm] = useState(12);
  const [marginYmm, setMarginYmm] = useState(10);
  const [fontSize, setFontSize] = useState(10);
  const [color, setColor] = useState('#000000');
  const [secondLine, setSecondLine] = useState('');
  const [renameToRange, setRenameToRange] = useState(false);

  const [status, setStatus] = useState<ProcessingStatus>('idle');
  const [progress, setProgress] = useState(0);
  const [progressMessage, setProgressMessage] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [resultBlob, setResultBlob] = useState<Blob | null>(null);
  const [resultName, setResultName] = useState('');
  const [entries, setEntries] = useState<BatesIndexEntry[]>([]);
  const [csv, setCsv] = useState('');
  const cancelledRef = useRef(false);

  const isProcessing = status === 'processing';

  const clearResult = useCallback(() => {
    setResultBlob(null);
    setEntries([]);
    setCsv('');
    setStatus(prev => (prev === 'processing' ? prev : 'idle'));
  }, []);

  const handleFilesSelected = useCallback((selected: File[]) => {
    if (selected.length === 0) return;
    setError(null);
    clearResult();
    const added: BatesFileItem[] = selected.map(file => ({ id: `bates-${nextId++}`, file, pageCount: null, range: '' }));
    setItems(prev => [...prev, ...added]);
    // Count pages in the background so ranges and the preview can be checked
    void (async () => {
      const pdfLib = await loadPdfLib();
      for (const item of added) {
        let pageCount = -1;
        try {
          const pdf = await pdfLib.PDFDocument.load(new Uint8Array(await item.file.arrayBuffer()), { ignoreEncryption: true, updateMetadata: false });
          pageCount = pdf.getPageCount();
        } catch {
          pageCount = -1;
        }
        setItems(prev => prev.map(p => (p.id === item.id ? { ...p, pageCount } : p)));
      }
    })();
  }, [clearResult]);

  const move = (index: number, delta: number) => {
    setItems(prev => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
    clearResult();
  };

  const remove = (id: string) => {
    setItems(prev => prev.filter(p => p.id !== id));
    clearResult();
  };

  const setRange = (id: string, range: string) => {
    setItems(prev => prev.map(p => (p.id === id ? { ...p, range } : p)));
    clearResult();
  };

  const formatOptions = useMemo(() => ({ prefix, suffix, digits }), [prefix, suffix, digits]);

  /** Per-file preview of the range each file will receive, plus range errors. */
  const preview = useMemo(() => {
    const counts: number[] = [];
    const rangeErrors: boolean[] = [];
    let ready = items.length > 0;
    for (const item of items) {
      if (item.pageCount === null || item.pageCount < 0) {
        ready = false;
        counts.push(0);
        rangeErrors.push(false);
        continue;
      }
      try {
        counts.push(parseBatesPageRange(item.range, item.pageCount).length);
        rangeErrors.push(false);
      } catch {
        counts.push(0);
        rangeErrors.push(true);
        ready = false;
      }
    }
    const plans = planBatesSequence(counts, {
      startNumber: Math.max(0, Math.floor(startNumber) || 0),
      increment: Math.max(1, Math.floor(increment) || 1),
      continuous,
    });
    const labels = plans.map(plan =>
      plan.firstNumber === null || plan.lastNumber === null
        ? ''
        : plan.firstNumber === plan.lastNumber
          ? formatBatesNumber(plan.firstNumber, formatOptions)
          : `${formatBatesNumber(plan.firstNumber, formatOptions)} – ${formatBatesNumber(plan.lastNumber, formatOptions)}`
    );
    return { labels, rangeErrors, ready, totalPages: counts.reduce((a, b) => a + b, 0) };
  }, [items, startNumber, increment, continuous, formatOptions]);

  const sample = formatBatesNumber(Math.max(0, Math.floor(startNumber) || 0), formatOptions);
  const hasUnreadable = items.some(item => item.pageCount === -1);
  const hasRangeError = preview.rangeErrors.some(Boolean);
  const stillCounting = items.some(item => item.pageCount === null);

  const handleApply = async () => {
    if (items.length === 0) return;
    cancelledRef.current = false;
    setStatus('processing');
    setProgress(0);
    setProgressMessage(t('batesNumbering.working'));
    setError(null);
    setResultBlob(null);

    const output = await applyBatesNumbering(
      items.map(item => item.file),
      {
        prefix,
        suffix,
        digits,
        startNumber: Math.floor(startNumber) || 0,
        increment: Math.floor(increment) || 1,
        continuous,
        position,
        marginX: marginXmm * MM_TO_PT,
        marginY: marginYmm * MM_TO_PT,
        fontSize,
        color,
        secondLine,
        renameToRange,
        pageRanges: items.map(item => item.range),
      },
      (value, message) => {
        if (cancelledRef.current) return;
        setProgress(value);
        if (message) setProgressMessage(message);
      },
      () => cancelledRef.current
    );

    if (cancelledRef.current) {
      setStatus('idle');
      return;
    }
    if (output.success && output.result) {
      const meta = (output.metadata ?? {}) as { entries?: BatesIndexEntry[]; csv?: string };
      setResultBlob(output.result as Blob);
      setResultName(output.filename || 'bates-numbered.pdf');
      setEntries(meta.entries ?? []);
      setCsv(meta.csv ?? '');
      setStatus('complete');
    } else {
      setError(output.error?.message || t('batesNumbering.failed'));
      setStatus('error');
    }
  };

  const handleClear = () => {
    setItems([]);
    setError(null);
    clearResult();
    setStatus('idle');
  };

  const csvBlob = useMemo(() => (csv ? new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' }) : null), [csv]);

  const positionLabel = (p: BatesPosition) => t(`batesNumbering.position_${p.replace('-', '_')}`);

  return (
    <div className={`space-y-6 ${className}`.trim()}>
      <FileUploader
        accept={['application/pdf']}
        multiple
        maxFiles={200}
        onFilesSelected={handleFilesSelected}
        onError={setError}
        disabled={isProcessing}
        label={items.length ? t('batesNumbering.addMoreLabel') : t('batesNumbering.uploadLabel')}
        description={t('batesNumbering.uploadDescription')}
      />

      {error && (
        <div role="alert" className="p-4 rounded-xl bg-red-50 border border-red-200 text-red-700 text-sm">
          {error}
        </div>
      )}

      {items.length > 0 && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* File list */}
          <div className="lg:col-span-7 space-y-4">
            <Card variant="default" className="p-4 sm:p-5">
              <div className="flex items-center justify-between gap-3 mb-3">
                <h3 className="text-base font-semibold text-[hsl(var(--color-foreground))] flex items-center gap-2">
                  <FileText className="w-4 h-4 text-[hsl(var(--color-primary))]" aria-hidden="true" />
                  {t('batesNumbering.filesTitle', { count: items.length })}
                </h3>
                <Button variant="ghost" size="sm" onClick={handleClear} disabled={isProcessing}>
                  <RefreshCw className="w-4 h-4 mr-1" aria-hidden="true" />
                  {t('batesNumbering.clearAll')}
                </Button>
              </div>
              <p className={`${hintClass} mb-3 mt-0`}>{t('batesNumbering.orderHint')}</p>

              <ol className="space-y-2">
                {items.map((item, index) => (
                  <li
                    key={item.id}
                    className="rounded-xl border border-[hsl(var(--color-border))] bg-[hsl(var(--color-muted))] p-3"
                  >
                    <div className="flex items-start gap-2">
                      <span className="mt-0.5 shrink-0 w-6 h-6 rounded-full bg-[hsl(var(--color-card))] border border-[hsl(var(--color-border))] text-xs font-semibold flex items-center justify-center text-[hsl(var(--color-foreground))]">
                        {index + 1}
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-[hsl(var(--color-foreground))] break-all">{item.file.name}</p>
                        <p className="text-xs text-[hsl(var(--color-muted-foreground))]">
                          {item.pageCount === null
                            ? t('batesNumbering.countingPages')
                            : item.pageCount < 0
                              ? <span className="text-red-700">{t('batesNumbering.unreadable')}</span>
                              : t('batesNumbering.pageCount', { count: item.pageCount })}
                          {preview.labels[index] && !preview.rangeErrors[index] && (
                            <span className="ml-2 font-mono text-[hsl(var(--color-foreground))]">{preview.labels[index]}</span>
                          )}
                        </p>
                      </div>
                      <div className="flex shrink-0 gap-1">
                        <button
                          type="button"
                          onClick={() => move(index, -1)}
                          disabled={index === 0 || isProcessing}
                          aria-label={t('batesNumbering.moveUp')}
                          title={t('batesNumbering.moveUp')}
                          className="h-9 w-9 rounded-lg border border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] flex items-center justify-center text-[hsl(var(--color-foreground))] disabled:opacity-40 hover:bg-[hsl(var(--color-secondary))]"
                        >
                          <ArrowUp className="w-4 h-4" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          onClick={() => move(index, 1)}
                          disabled={index === items.length - 1 || isProcessing}
                          aria-label={t('batesNumbering.moveDown')}
                          title={t('batesNumbering.moveDown')}
                          className="h-9 w-9 rounded-lg border border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] flex items-center justify-center text-[hsl(var(--color-foreground))] disabled:opacity-40 hover:bg-[hsl(var(--color-secondary))]"
                        >
                          <ArrowDown className="w-4 h-4" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          onClick={() => remove(item.id)}
                          disabled={isProcessing}
                          aria-label={t('batesNumbering.remove')}
                          title={t('batesNumbering.remove')}
                          className="h-9 w-9 rounded-lg border border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] flex items-center justify-center text-red-600 disabled:opacity-40 hover:bg-red-50"
                        >
                          <Trash2 className="w-4 h-4" aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                    <div className="mt-2 flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-2 sm:pl-8">
                      <label htmlFor={`${item.id}-range`} className="text-xs font-medium text-[hsl(var(--color-muted-foreground))] shrink-0">
                        {t('batesNumbering.pageRange')}
                      </label>
                      <input
                        id={`${item.id}-range`}
                        type="text"
                        inputMode="text"
                        value={item.range}
                        onChange={e => setRange(item.id, e.target.value)}
                        placeholder={t('batesNumbering.pageRangePlaceholder')}
                        disabled={isProcessing}
                        aria-invalid={preview.rangeErrors[index]}
                        className={`${inputClass} sm:max-w-[220px] py-1.5 ${preview.rangeErrors[index] ? 'border-red-400 focus:ring-red-300' : ''}`}
                      />
                      {preview.rangeErrors[index] && (
                        <span className="text-xs text-red-700">{t('batesNumbering.pageRangeInvalid')}</span>
                      )}
                    </div>
                  </li>
                ))}
              </ol>
            </Card>
          </div>

          {/* Options */}
          <div className="lg:col-span-5 space-y-4">
            <Card variant="default" className="p-4 sm:p-5 space-y-4">
              <h3 className="text-base font-semibold text-[hsl(var(--color-foreground))] flex items-center gap-2">
                <Hash className="w-4 h-4 text-[hsl(var(--color-primary))]" aria-hidden="true" />
                {t('batesNumbering.numberTitle')}
              </h3>

              <div className="rounded-xl border border-[hsl(var(--color-border))] bg-[hsl(var(--color-muted))] px-3 py-2">
                <p className="text-xs text-[hsl(var(--color-muted-foreground))]">{t('batesNumbering.example')}</p>
                <p className="font-mono text-lg text-[hsl(var(--color-foreground))] break-all">{sample}</p>
                {secondLine.trim() && <p className="font-mono text-sm text-[hsl(var(--color-foreground))] break-all">{secondLine.trim()}</p>}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="bates-prefix" className={labelClass}>{t('batesNumbering.prefix')}</label>
                  <input id="bates-prefix" type="text" value={prefix} onChange={e => { setPrefix(e.target.value); clearResult(); }} placeholder="ABC" disabled={isProcessing} className={inputClass} />
                </div>
                <div>
                  <label htmlFor="bates-suffix" className={labelClass}>{t('batesNumbering.suffix')}</label>
                  <input id="bates-suffix" type="text" value={suffix} onChange={e => { setSuffix(e.target.value); clearResult(); }} disabled={isProcessing} className={inputClass} />
                </div>
                <div>
                  <label htmlFor="bates-digits" className={labelClass}>{t('batesNumbering.digits')}</label>
                  <input
                    id="bates-digits" type="number" inputMode="numeric" min={BATES_MIN_DIGITS} max={BATES_MAX_DIGITS} value={digits}
                    onChange={e => { setDigits(Math.min(BATES_MAX_DIGITS, Math.max(BATES_MIN_DIGITS, parseInt(e.target.value, 10) || BATES_MIN_DIGITS))); clearResult(); }}
                    disabled={isProcessing} className={inputClass}
                  />
                </div>
                <div>
                  <label htmlFor="bates-start" className={labelClass}>{t('batesNumbering.startNumber')}</label>
                  <input
                    id="bates-start" type="number" inputMode="numeric" min={0} value={startNumber}
                    onChange={e => { setStartNumber(Math.max(0, parseInt(e.target.value, 10) || 0)); clearResult(); }}
                    disabled={isProcessing} className={inputClass}
                  />
                </div>
                <div>
                  <label htmlFor="bates-increment" className={labelClass}>{t('batesNumbering.increment')}</label>
                  <input
                    id="bates-increment" type="number" inputMode="numeric" min={1} value={increment}
                    onChange={e => { setIncrement(Math.max(1, parseInt(e.target.value, 10) || 1)); clearResult(); }}
                    disabled={isProcessing} className={inputClass}
                  />
                </div>
                <div>
                  <label htmlFor="bates-second" className={labelClass}>{t('batesNumbering.secondLine')}</label>
                  <input id="bates-second" type="text" value={secondLine} onChange={e => { setSecondLine(e.target.value); clearResult(); }} placeholder="CONFIDENTIAL" disabled={isProcessing} className={inputClass} />
                </div>
              </div>

              <fieldset className="space-y-2">
                <legend className={labelClass}>{t('batesNumbering.sequence')}</legend>
                {[
                  { value: true, label: t('batesNumbering.sequenceContinuous'), hint: t('batesNumbering.sequenceContinuousHint') },
                  { value: false, label: t('batesNumbering.sequencePerFile'), hint: t('batesNumbering.sequencePerFileHint') },
                ].map(option => (
                  <label
                    key={String(option.value)}
                    className={`flex items-start gap-3 rounded-xl border p-3 cursor-pointer ${
                      continuous === option.value
                        ? 'border-[hsl(var(--color-primary))] bg-[hsl(var(--color-primary)/0.06)]'
                        : 'border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))]'
                    }`}
                  >
                    <input
                      type="radio" name="bates-sequence" className="mt-1 h-4 w-4" checked={continuous === option.value}
                      onChange={() => { setContinuous(option.value); clearResult(); }} disabled={isProcessing}
                    />
                    <span>
                      <span className="block text-sm font-medium text-[hsl(var(--color-foreground))]">{option.label}</span>
                      <span className="block text-xs text-[hsl(var(--color-muted-foreground))]">{option.hint}</span>
                    </span>
                  </label>
                ))}
              </fieldset>
            </Card>

            <Card variant="default" className="p-4 sm:p-5 space-y-4">
              <h3 className="text-base font-semibold text-[hsl(var(--color-foreground))]">{t('batesNumbering.appearanceTitle')}</h3>

              <div>
                <span className={labelClass}>{t('batesNumbering.position')}</span>
                <div className="flex items-start gap-4">
                  <div
                    role="radiogroup"
                    aria-label={t('batesNumbering.position')}
                    className="flex flex-col justify-between p-2 w-[150px] h-[190px] shrink-0 rounded-md border-2 border-[hsl(var(--color-border))] bg-white shadow-sm"
                  >
                    {[BATES_POSITIONS.slice(0, 3), BATES_POSITIONS.slice(3)].map((row, rowIndex) => (
                      <div key={rowIndex} className="grid grid-cols-3 gap-1">
                        {row.map(p => (
                          <button
                            key={p}
                            type="button"
                            role="radio"
                            aria-checked={position === p}
                            aria-label={positionLabel(p)}
                            title={positionLabel(p)}
                            onClick={() => { setPosition(p); clearResult(); }}
                            disabled={isProcessing}
                            className={`h-10 rounded-md border text-[10px] font-mono flex items-center justify-center ${
                              position === p
                                ? 'bg-[hsl(var(--color-primary))] border-[hsl(var(--color-primary))] text-[hsl(var(--color-primary-foreground))]'
                                : 'bg-[hsl(var(--color-muted))] border-[hsl(var(--color-border))] text-[hsl(var(--color-muted-foreground))] hover:bg-[hsl(var(--color-secondary))]'
                            }`}
                          >
                            {position === p ? '001' : ''}
                          </button>
                        ))}
                      </div>
                    ))}
                  </div>
                  <p className="text-sm text-[hsl(var(--color-foreground))] pt-1">
                    {positionLabel(position)}
                    <span className={`${hintClass} block`}>{t('batesNumbering.positionHint')}</span>
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="bates-mx" className={labelClass}>{t('batesNumbering.marginSide')}</label>
                  <input
                    id="bates-mx" type="number" inputMode="decimal" min={0} max={100} step={1} value={marginXmm}
                    onChange={e => { setMarginXmm(Math.max(0, parseFloat(e.target.value) || 0)); clearResult(); }}
                    disabled={isProcessing} className={inputClass}
                  />
                </div>
                <div>
                  <label htmlFor="bates-my" className={labelClass}>{t('batesNumbering.marginEdge')}</label>
                  <input
                    id="bates-my" type="number" inputMode="decimal" min={0} max={100} step={1} value={marginYmm}
                    onChange={e => { setMarginYmm(Math.max(0, parseFloat(e.target.value) || 0)); clearResult(); }}
                    disabled={isProcessing} className={inputClass}
                  />
                </div>
                <div>
                  <label htmlFor="bates-size" className={labelClass}>{t('batesNumbering.fontSize')}</label>
                  <input
                    id="bates-size" type="number" inputMode="decimal" min={4} max={72} value={fontSize}
                    onChange={e => { setFontSize(Math.min(72, Math.max(4, parseFloat(e.target.value) || 10))); clearResult(); }}
                    disabled={isProcessing} className={inputClass}
                  />
                </div>
                <div>
                  <label htmlFor="bates-color" className={labelClass}>{t('batesNumbering.color')}</label>
                  <div className="flex items-center gap-2">
                    <input
                      id="bates-color" type="color" value={color} onChange={e => { setColor(e.target.value); clearResult(); }} disabled={isProcessing}
                      className="h-[38px] w-14 rounded-lg border border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] p-1 cursor-pointer"
                    />
                    <span className="font-mono text-xs text-[hsl(var(--color-muted-foreground))]">{color.toUpperCase()}</span>
                  </div>
                </div>
              </div>

              <label className="flex items-start gap-3 cursor-pointer">
                <input
                  type="checkbox" className="mt-1 h-4 w-4" checked={renameToRange}
                  onChange={e => { setRenameToRange(e.target.checked); clearResult(); }} disabled={isProcessing}
                />
                <span>
                  <span className="block text-sm font-medium text-[hsl(var(--color-foreground))]">{t('batesNumbering.renameToRange')}</span>
                  <span className="block text-xs text-[hsl(var(--color-muted-foreground))]">{t('batesNumbering.renameToRangeHint')}</span>
                </span>
              </label>
            </Card>

            <Button
              variant="primary"
              size="lg"
              className="w-full"
              onClick={handleApply}
              disabled={isProcessing || stillCounting || hasUnreadable || hasRangeError || preview.totalPages === 0}
              loading={isProcessing}
            >
              <Plus className="w-4 h-4 mr-2" aria-hidden="true" />
              {t('batesNumbering.apply', { count: preview.totalPages })}
            </Button>
            {hasUnreadable && <p className="text-xs text-red-700">{t('batesNumbering.removeUnreadable')}</p>}
            <p className={hintClass}>{t('batesNumbering.fontNote')}</p>
          </div>
        </div>
      )}

      {isProcessing && (
        <ProcessingProgress
          progress={progress}
          status={status}
          message={progressMessage}
          onCancel={() => { cancelledRef.current = true; setStatus('idle'); }}
          showPercentage
        />
      )}

      {status === 'complete' && resultBlob && (
        <Card variant="default" className="p-4 sm:p-5 space-y-4 border-green-200 bg-green-50">
          <div>
            <h3 className="text-base font-semibold text-green-900">{t('batesNumbering.doneTitle')}</h3>
            <p className="text-sm text-green-800">
              {entries.length > 1 ? t('batesNumbering.doneZip', { count: entries.length }) : t('batesNumbering.donePdf')}
            </p>
          </div>
          <div className="flex flex-col sm:flex-row gap-3">
            <DownloadButton file={resultBlob} filename={resultName} label={entries.length > 1 ? t('batesNumbering.downloadZip') : t('batesNumbering.downloadPdf')} />
            {csvBlob && (
              <DownloadButton file={csvBlob} filename="bates-index.csv" label={t('batesNumbering.downloadCsv')} variant="outline" />
            )}
          </div>
          {entries.length > 0 && (
            <div className="overflow-x-auto rounded-lg border border-green-200 bg-white">
              <table className="w-full text-sm text-left">
                <thead className="bg-[hsl(var(--color-muted))] text-[hsl(var(--color-foreground))]">
                  <tr>
                    <th className="px-3 py-2 font-semibold">{t('batesNumbering.colFile')}</th>
                    <th className="px-3 py-2 font-semibold">{t('batesNumbering.colFirst')}</th>
                    <th className="px-3 py-2 font-semibold">{t('batesNumbering.colLast')}</th>
                    <th className="px-3 py-2 font-semibold text-right">{t('batesNumbering.colPages')}</th>
                  </tr>
                </thead>
                <tbody>
                  {entries.map((entry, index) => (
                    <tr key={`${entry.outputName}-${index}`} className="border-t border-[hsl(var(--color-border))] text-[hsl(var(--color-foreground))]">
                      <td className="px-3 py-2 break-all min-w-[140px]">
                        {entry.sourceName}
                        {entry.outputName !== entry.sourceName && (
                          <span className="block text-xs text-[hsl(var(--color-muted-foreground))]">→ {entry.outputName}</span>
                        )}
                      </td>
                      <td className="px-3 py-2 font-mono whitespace-nowrap">{entry.firstBates || '—'}</td>
                      <td className="px-3 py-2 font-mono whitespace-nowrap">{entry.lastBates || '—'}</td>
                      <td className="px-3 py-2 text-right whitespace-nowrap">
                        {entry.stampedPages === entry.pageCount ? entry.pageCount : `${entry.stampedPages} / ${entry.pageCount}`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}
    </div>
  );
}

export default BatesNumberingTool;

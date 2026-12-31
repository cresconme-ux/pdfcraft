'use client';

import React, { useCallback, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { FileUploader } from '../FileUploader';
import { ProcessingProgress, ProcessingStatus } from '../ProcessingProgress';
import { DownloadButton } from '../DownloadButton';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import {
  runPreflight,
  applyQuickFixes,
  reportToHtml,
  reportToJson,
  formatPageList,
  titleFromFileName,
  isValidLanguageTag,
  DEFAULT_MIN_DPI,
  PREFLIGHT_GROUPS,
  PREFLIGHT_PROFILES,
  type PreflightGroup,
  type PreflightItem,
  type PreflightProfile,
  type PreflightReport,
  type PreflightSeverity,
} from '@/lib/pdf/processors/preflight-check';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  FileSearch,
  HelpCircle,
  Info,
  RefreshCw,
  Wrench,
  XCircle,
} from 'lucide-react';

export interface PreflightCheckToolProps {
  className?: string;
}

const SEVERITY_ORDER: PreflightSeverity[] = ['fail', 'warn', 'unknown', 'pass', 'info'];

const SEVERITY_STYLE: Record<PreflightSeverity, { badge: string; tile: string; icon: React.ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }> }> = {
  fail: {
    badge: 'bg-red-50 text-red-700 border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-900',
    tile: 'text-red-700 dark:text-red-300',
    icon: XCircle,
  },
  warn: {
    badge: 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-900',
    tile: 'text-amber-700 dark:text-amber-300',
    icon: AlertTriangle,
  },
  unknown: {
    badge: 'bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-950/40 dark:text-violet-300 dark:border-violet-900',
    tile: 'text-violet-700 dark:text-violet-300',
    icon: HelpCircle,
  },
  pass: {
    badge: 'bg-green-50 text-green-700 border-green-200 dark:bg-green-950/40 dark:text-green-300 dark:border-green-900',
    tile: 'text-green-700 dark:text-green-300',
    icon: CheckCircle2,
  },
  info: {
    badge: 'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-900',
    tile: 'text-blue-700 dark:text-blue-300',
    icon: Info,
  },
};

const inputClass =
  'w-full px-3 py-2 text-sm rounded-lg border border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] text-[hsl(var(--color-foreground))] focus:outline-none focus:ring-2 focus:ring-[hsl(var(--color-ring))] disabled:opacity-60';
const labelClass = 'block text-sm font-medium text-[hsl(var(--color-foreground))] mb-1';
const mutedText = 'text-[hsl(var(--color-muted-foreground))]';

export function PreflightCheckTool({ className = '' }: PreflightCheckToolProps) {
  const t = useTranslations('common');
  const locale = useLocale();

  const [file, setFile] = useState<File | null>(null);
  const [profile, setProfile] = useState<PreflightProfile>('screen');
  /** null = follow the profile default */
  const [customDpi, setCustomDpi] = useState<number | null>(null);
  const [bookmarkThreshold, setBookmarkThreshold] = useState(20);
  const [report, setReport] = useState<PreflightReport | null>(null);
  const [status, setStatus] = useState<ProcessingStatus>('idle');
  const [progress, setProgress] = useState(0);
  const [progressMessage, setProgressMessage] = useState('');
  const [error, setError] = useState<string | null>(null);
  const runIdRef = useRef(0);

  // Quick fixes
  const [fixTitle, setFixTitle] = useState(false);
  const [titleText, setTitleText] = useState('');
  const [fixLanguage, setFixLanguage] = useState(false);
  const [languageText, setLanguageText] = useState('en');
  const [fixDisplayTitle, setFixDisplayTitle] = useState(false);
  const [fixing, setFixing] = useState(false);
  const [fixError, setFixError] = useState<string | null>(null);
  const [fixedBlob, setFixedBlob] = useState<Blob | null>(null);
  const [fixedName, setFixedName] = useState('');

  const minDpi = customDpi ?? DEFAULT_MIN_DPI[profile];
  const isProcessing = status === 'processing';

  const run = useCallback(async (target: File, nextProfile: PreflightProfile, dpi: number, threshold: number) => {
    const runId = ++runIdRef.current;
    setStatus('processing');
    setProgress(0);
    setProgressMessage(t('preflightCheck.working'));
    setError(null);
    setFixedBlob(null);
    setFixError(null);
    try {
      const result = await runPreflight(target, {
        profile: nextProfile,
        minImageDpi: dpi,
        bookmarkPageThreshold: threshold,
        onProgress: (value, message) => {
          if (runId !== runIdRef.current) return;
          setProgress(value);
          if (message) setProgressMessage(message);
        },
      });
      if (runId !== runIdRef.current) return;
      setReport(result);
      setFixTitle(result.quickFixes.title);
      setFixLanguage(result.quickFixes.language);
      setFixDisplayTitle(result.quickFixes.displayDocTitle);
      setStatus('complete');
    } catch (err) {
      if (runId !== runIdRef.current) return;
      setReport(null);
      setError(`${t('preflightCheck.failed')} ${err instanceof Error ? err.message : ''}`.trim());
      setStatus('error');
    }
  }, [t]);

  const handleFileSelected = useCallback((selected: File[]) => {
    if (selected.length === 0) return;
    const next = selected[0];
    setFile(next);
    setReport(null);
    setTitleText(titleFromFileName(next.name));
    void run(next, profile, minDpi, bookmarkThreshold);
  }, [run, profile, minDpi, bookmarkThreshold]);

  const handleProfile = (next: PreflightProfile) => {
    setProfile(next);
    if (file) void run(file, next, customDpi ?? DEFAULT_MIN_DPI[next], bookmarkThreshold);
  };

  const handleRecheck = () => {
    if (file) void run(file, profile, minDpi, bookmarkThreshold);
  };

  const handleClear = () => {
    runIdRef.current++;
    setFile(null);
    setReport(null);
    setError(null);
    setFixedBlob(null);
    setStatus('idle');
  };

  const handleApplyFixes = async () => {
    if (!file) return;
    setFixing(true);
    setFixError(null);
    setFixedBlob(null);
    const output = await applyQuickFixes(file, {
      title: fixTitle ? titleText : undefined,
      language: fixLanguage ? languageText : undefined,
      displayDocTitle: fixDisplayTitle,
    });
    setFixing(false);
    if (output.success && output.result) {
      setFixedBlob(output.result as Blob);
      setFixedName(output.filename || 'fixed.pdf');
    } else {
      setFixError(output.error?.message || t('preflightCheck.fixFailed'));
    }
  };

  const jsonBlob = useMemo(
    () => (report ? new Blob([reportToJson(report)], { type: 'application/json' }) : null),
    [report]
  );
  const htmlBlob = useMemo(
    () => (report ? new Blob([reportToHtml(report)], { type: 'text/html;charset=utf-8' }) : null),
    [report]
  );
  const baseName = (report?.fileName ?? 'document').replace(/\.pdf$/i, '');

  const grouped = useMemo(() => {
    const map = new Map<PreflightGroup, PreflightItem[]>();
    if (!report) return map;
    for (const group of PREFLIGHT_GROUPS) {
      const rows = report.items
        .filter(item => item.group === group)
        .sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity));
      if (rows.length) map.set(group, rows);
    }
    return map;
  }, [report]);

  const severityLabel = (severity: PreflightSeverity) => t(`preflightCheck.severity_${severity}`);

  const renderBadge = (severity: PreflightSeverity) => {
    const Icon = SEVERITY_STYLE[severity].icon;
    return (
      <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-semibold whitespace-nowrap ${SEVERITY_STYLE[severity].badge}`}>
        <Icon className="w-3.5 h-3.5" aria-hidden="true" />
        {severityLabel(severity)}
      </span>
    );
  };
  const VerdictIcon = SEVERITY_STYLE[report?.verdict ?? 'pass'].icon;

  const anyFixChosen = (fixTitle && titleText.trim() !== '') || (fixLanguage && languageText.trim() !== '') || fixDisplayTitle;
  const languageInvalid = fixLanguage && languageText.trim() !== '' && !isValidLanguageTag(languageText);

  return (
    <div className={`space-y-6 ${className}`.trim()}>
      {!file && (
        <FileUploader
          accept={['application/pdf']}
          multiple={false}
          onFilesSelected={handleFileSelected}
          onError={setError}
          disabled={isProcessing}
          label={t('preflightCheck.uploadLabel')}
          description={t('preflightCheck.uploadDescription')}
        />
      )}

      {/* Profile and options */}
      <Card variant="default" className="p-4 sm:p-5 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-base font-semibold text-[hsl(var(--color-foreground))] flex items-center gap-2">
            <FileSearch className="w-4 h-4 text-[hsl(var(--color-primary))]" aria-hidden="true" />
            {t('preflightCheck.profileTitle')}
          </h3>
          {file && (
            <Button variant="ghost" size="sm" onClick={handleClear} disabled={isProcessing}>
              <RefreshCw className="w-4 h-4 mr-1" aria-hidden="true" />
              {t('preflightCheck.otherFile')}
            </Button>
          )}
        </div>

        <div role="radiogroup" aria-label={t('preflightCheck.profileTitle')} className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-2">
          {PREFLIGHT_PROFILES.map(p => (
            <button
              key={p}
              type="button"
              role="radio"
              aria-checked={profile === p}
              onClick={() => handleProfile(p)}
              disabled={isProcessing}
              className={`text-left rounded-xl border p-3 transition-colors disabled:opacity-60 ${
                profile === p
                  ? 'border-[hsl(var(--color-primary))] bg-[hsl(var(--color-primary)/0.07)] ring-1 ring-[hsl(var(--color-primary))]'
                  : 'border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] hover:bg-[hsl(var(--color-muted))]'
              }`}
            >
              <span className="block text-sm font-semibold text-[hsl(var(--color-foreground))]">{t(`preflightCheck.profile_${p}`)}</span>
              <span className={`block text-xs ${mutedText}`}>{t(`preflightCheck.profile_${p}_hint`)}</span>
            </button>
          ))}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
          <div>
            <label htmlFor="preflight-dpi" className={labelClass}>{t('preflightCheck.minDpi')}</label>
            <input
              id="preflight-dpi" type="number" inputMode="numeric" min={36} max={2400} step={1} value={minDpi}
              onChange={e => setCustomDpi(Math.max(1, parseInt(e.target.value, 10) || DEFAULT_MIN_DPI[profile]))}
              disabled={isProcessing} className={inputClass}
            />
          </div>
          <div>
            <label htmlFor="preflight-bookmarks" className={labelClass}>{t('preflightCheck.bookmarkThreshold')}</label>
            <input
              id="preflight-bookmarks" type="number" inputMode="numeric" min={1} max={10000} value={bookmarkThreshold}
              onChange={e => setBookmarkThreshold(Math.max(1, parseInt(e.target.value, 10) || 20))}
              disabled={isProcessing} className={inputClass}
            />
          </div>
          <Button variant="outline" onClick={handleRecheck} disabled={!file || isProcessing} className="w-full">
            <RefreshCw className="w-4 h-4 mr-2" aria-hidden="true" />
            {t('preflightCheck.recheck')}
          </Button>
        </div>
        <p className={`text-xs ${mutedText}`}>{t('preflightCheck.dpiHint')}</p>
      </Card>

      {error && (
        <div role="alert" className="p-4 rounded-xl bg-red-50 border border-red-200 text-red-700 text-sm">
          {error}
        </div>
      )}

      {isProcessing && (
        <ProcessingProgress progress={progress} status={status} message={progressMessage} showPercentage />
      )}

      {report && !isProcessing && (
        <>
          {/* Summary */}
          <Card variant="default" className="p-4 sm:p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
              <div className="min-w-0">
                <h3 className="text-base font-semibold text-[hsl(var(--color-foreground))] break-all">{report.fileName}</h3>
                <p className={`text-sm ${mutedText}`}>
                  {t('preflightCheck.fileMeta', {
                    pages: report.facts.pageCount,
                    size: (report.fileSize / 1024 / 1024).toFixed(2),
                    version: report.facts.pdfVersion ?? '?',
                  })}
                  {' · '}
                  {t(`preflightCheck.profile_${report.profile}`)}
                </p>
              </div>
              <span
                className={`inline-flex items-center gap-2 self-start rounded-xl border px-3 py-2 text-sm font-semibold ${
                  SEVERITY_STYLE[report.verdict].badge
                }`}
              >
                <VerdictIcon className="w-4 h-4" aria-hidden="true" />
                {t(`preflightCheck.verdict_${report.verdict}`)}
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              {SEVERITY_ORDER.map(severity => (
                <div key={severity} className="rounded-xl border border-[hsl(var(--color-border))] bg-[hsl(var(--color-muted))] px-3 py-2">
                  <div className={`text-2xl font-bold leading-tight ${SEVERITY_STYLE[severity].tile}`}>{report.summary[severity]}</div>
                  <div className="text-xs font-medium text-[hsl(var(--color-foreground))]">{t(`preflightCheck.count_${severity}`)}</div>
                </div>
              ))}
            </div>

            <div className="flex flex-col sm:flex-row gap-2">
              <DownloadButton file={htmlBlob} filename={`${baseName}_preflight.html`} label={t('preflightCheck.exportHtml')} variant="outline" size="sm" showFileSize={false} />
              <DownloadButton file={jsonBlob} filename={`${baseName}_preflight.json`} label={t('preflightCheck.exportJson')} variant="outline" size="sm" showFileSize={false} />
            </div>
          </Card>

          {/* Quick fixes */}
          {!report.facts.encrypted && (
            <Card variant="default" className="p-4 sm:p-5 space-y-3">
              <h3 className="text-base font-semibold text-[hsl(var(--color-foreground))] flex items-center gap-2">
                <Wrench className="w-4 h-4 text-[hsl(var(--color-primary))]" aria-hidden="true" />
                {t('preflightCheck.quickFixTitle')}
              </h3>
              <p className={`text-sm ${mutedText}`}>{t('preflightCheck.quickFixIntro')}</p>

              <div className="space-y-3">
                <div className="rounded-xl border border-[hsl(var(--color-border))] p-3">
                  <label className="flex items-center gap-3 cursor-pointer">
                    <input type="checkbox" className="h-4 w-4" checked={fixTitle} onChange={e => setFixTitle(e.target.checked)} disabled={fixing} />
                    <span className="text-sm font-medium text-[hsl(var(--color-foreground))]">{t('preflightCheck.fixTitle')}</span>
                    {!report.quickFixes.title && <span className={`text-xs ${mutedText}`}>{t('preflightCheck.alreadySet')}</span>}
                  </label>
                  {fixTitle && (
                    <input
                      type="text" value={titleText} onChange={e => setTitleText(e.target.value)} disabled={fixing}
                      aria-label={t('preflightCheck.fixTitle')} className={`${inputClass} mt-2`}
                    />
                  )}
                </div>
                <div className="rounded-xl border border-[hsl(var(--color-border))] p-3">
                  <label className="flex items-center gap-3 cursor-pointer">
                    <input type="checkbox" className="h-4 w-4" checked={fixLanguage} onChange={e => setFixLanguage(e.target.checked)} disabled={fixing} />
                    <span className="text-sm font-medium text-[hsl(var(--color-foreground))]">{t('preflightCheck.fixLanguage')}</span>
                    {!report.quickFixes.language && <span className={`text-xs ${mutedText}`}>{t('preflightCheck.alreadySet')}</span>}
                  </label>
                  {fixLanguage && (
                    <div className="mt-2">
                      <input
                        type="text" value={languageText} onChange={e => setLanguageText(e.target.value)} disabled={fixing} list="preflight-languages"
                        aria-label={t('preflightCheck.fixLanguage')} aria-invalid={languageInvalid} autoCapitalize="none" spellCheck={false}
                        className={`${inputClass} sm:max-w-[200px] ${languageInvalid ? 'border-red-400' : ''}`}
                      />
                      <datalist id="preflight-languages">
                        {['en', 'en-GB', 'en-US', 'ur', 'ur-PK', 'ar', 'hi', 'fr', 'de', 'es', 'zh', 'ja', 'ko', 'pt', 'it', 'tr', 'fa'].map(code => (
                          <option key={code} value={code} />
                        ))}
                      </datalist>
                      <p className={`text-xs mt-1 ${languageInvalid ? 'text-red-700' : mutedText}`}>{t('preflightCheck.languageHint')}</p>
                    </div>
                  )}
                </div>
                <div className="rounded-xl border border-[hsl(var(--color-border))] p-3">
                  <label className="flex items-center gap-3 cursor-pointer">
                    <input type="checkbox" className="h-4 w-4" checked={fixDisplayTitle} onChange={e => setFixDisplayTitle(e.target.checked)} disabled={fixing} />
                    <span className="text-sm font-medium text-[hsl(var(--color-foreground))]">{t('preflightCheck.fixDisplayTitle')}</span>
                    {!report.quickFixes.displayDocTitle && <span className={`text-xs ${mutedText}`}>{t('preflightCheck.alreadySet')}</span>}
                  </label>
                </div>
              </div>

              {fixError && <p role="alert" className="text-sm text-red-700">{fixError}</p>}

              <div className="flex flex-col sm:flex-row gap-2">
                <Button variant="primary" onClick={handleApplyFixes} disabled={!anyFixChosen || languageInvalid || fixing} loading={fixing}>
                  {t('preflightCheck.applyFixes')}
                </Button>
                {fixedBlob && <DownloadButton file={fixedBlob} filename={fixedName} label={t('preflightCheck.downloadFixed')} variant="outline" />}
              </div>
              {fixedBlob && <p className={`text-xs ${mutedText}`}>{t('preflightCheck.fixedNote')}</p>}
            </Card>
          )}

          {/* Findings */}
          <div className="space-y-3">
            {Array.from(grouped.entries()).map(([group, rows]) => {
              const counts = SEVERITY_ORDER.filter(s => s !== 'info' && s !== 'pass')
                .map(s => ({ s, n: rows.filter(r => r.severity === s).length }))
                .filter(c => c.n > 0);
              return (
                <details
                  key={`${report.generatedAt}-${group}`}
                  open={counts.length > 0}
                  className="group rounded-xl border border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] overflow-hidden"
                >
                  <summary className="flex items-center gap-2 cursor-pointer select-none px-4 py-3 list-none [&::-webkit-details-marker]:hidden hover:bg-[hsl(var(--color-muted))]">
                    <ChevronDown className="w-4 h-4 shrink-0 text-[hsl(var(--color-muted-foreground))] transition-transform -rotate-90 group-open:rotate-0" aria-hidden="true" />
                    <span className="text-sm font-semibold text-[hsl(var(--color-foreground))] flex-1">{t(`preflightCheck.group_${group}`)}</span>
                    <span className="flex flex-wrap justify-end gap-1">
                      {counts.length === 0 ? (
                        <span className={`text-xs ${mutedText}`}>{t('preflightCheck.nothingToFix')}</span>
                      ) : (
                        counts.map(c => (
                          <span key={c.s} className={`rounded-full border px-2 py-0.5 text-xs font-semibold ${SEVERITY_STYLE[c.s].badge}`}>
                            {c.n} {severityLabel(c.s)}
                          </span>
                        ))
                      )}
                    </span>
                  </summary>
                  <ul className="divide-y divide-[hsl(var(--color-border))] border-t border-[hsl(var(--color-border))]">
                    {rows.map(row => (
                      <li key={row.id} className="px-4 py-3 flex flex-col sm:flex-row gap-2 sm:gap-3">
                        <div className="sm:w-36 shrink-0">{renderBadge(row.severity)}</div>
                        <div className="min-w-0 flex-1">
                          <p className="text-sm font-medium text-[hsl(var(--color-foreground))] break-words">{row.title}</p>
                          <p className={`text-sm ${mutedText} break-words`}>{row.detail}</p>
                          {row.pages && row.pages.length > 0 && (
                            <p className="text-xs text-[hsl(var(--color-foreground))] mt-1">
                              <span className="font-semibold">{t('preflightCheck.pages')}:</span>{' '}
                              {formatPageList(row.pages, row.pagesTotal)}
                            </p>
                          )}
                          {row.fix && (
                            <p className="mt-2 text-sm rounded-lg bg-[hsl(var(--color-muted))] border border-[hsl(var(--color-border))] px-3 py-2 text-[hsl(var(--color-foreground))]">
                              <span className="font-semibold">{t('preflightCheck.howToFix')}:</span> {row.fix}
                              {row.fixTool && (
                                <Link
                                  href={`/${locale}/tools/${row.fixTool}`}
                                  target="_blank"
                                  rel="noopener"
                                  className="ml-2 inline-flex items-center gap-1 font-semibold text-[hsl(var(--color-primary))] underline underline-offset-2"
                                >
                                  {t('preflightCheck.openTool')}
                                  <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                                </Link>
                              )}
                            </p>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                </details>
              );
            })}
          </div>

          {/* Fonts */}
          {report.fonts.length > 0 && (
            <details className="group rounded-xl border border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] overflow-hidden">
              <summary className="flex items-center gap-2 cursor-pointer select-none px-4 py-3 list-none [&::-webkit-details-marker]:hidden hover:bg-[hsl(var(--color-muted))]">
                <ChevronDown className="w-4 h-4 shrink-0 text-[hsl(var(--color-muted-foreground))] transition-transform -rotate-90 group-open:rotate-0" aria-hidden="true" />
                <span className="text-sm font-semibold text-[hsl(var(--color-foreground))]">{t('preflightCheck.fontsTable', { count: report.fonts.length })}</span>
              </summary>
              <div className="overflow-x-auto border-t border-[hsl(var(--color-border))]">
                <table className="w-full text-sm text-left">
                  <thead className="bg-[hsl(var(--color-muted))] text-[hsl(var(--color-foreground))]">
                    <tr>
                      <th className="px-3 py-2 font-semibold">{t('preflightCheck.colFont')}</th>
                      <th className="px-3 py-2 font-semibold">{t('preflightCheck.colType')}</th>
                      <th className="px-3 py-2 font-semibold">{t('preflightCheck.colEmbedded')}</th>
                      <th className="px-3 py-2 font-semibold">{t('preflightCheck.colSubset')}</th>
                      <th className="px-3 py-2 font-semibold">{t('preflightCheck.pages')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.fonts.map((font, index) => (
                      <tr key={`${font.name}-${index}`} className="border-t border-[hsl(var(--color-border))] text-[hsl(var(--color-foreground))]">
                        <td className="px-3 py-2 break-all min-w-[140px]">{font.name}</td>
                        <td className="px-3 py-2 whitespace-nowrap">{font.type}</td>
                        <td className={`px-3 py-2 font-semibold ${font.embedded ? 'text-green-700' : 'text-red-700'}`}>{font.embedded ? t('preflightCheck.yes') : t('preflightCheck.no')}</td>
                        <td className="px-3 py-2">{font.subset ? t('preflightCheck.yes') : t('preflightCheck.no')}</td>
                        <td className="px-3 py-2">{formatPageList(font.pages.slice(0, 40), font.pages.length)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          )}

          {/* Images */}
          {report.images.length > 0 && (
            <details className="group rounded-xl border border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] overflow-hidden">
              <summary className="flex items-center gap-2 cursor-pointer select-none px-4 py-3 list-none [&::-webkit-details-marker]:hidden hover:bg-[hsl(var(--color-muted))]">
                <ChevronDown className="w-4 h-4 shrink-0 text-[hsl(var(--color-muted-foreground))] transition-transform -rotate-90 group-open:rotate-0" aria-hidden="true" />
                <span className="text-sm font-semibold text-[hsl(var(--color-foreground))]">{t('preflightCheck.imagesTable', { count: report.images.length })}</span>
              </summary>
              <div className="overflow-x-auto border-t border-[hsl(var(--color-border))]">
                <table className="w-full text-sm text-left">
                  <thead className="bg-[hsl(var(--color-muted))] text-[hsl(var(--color-foreground))]">
                    <tr>
                      <th className="px-3 py-2 font-semibold">{t('preflightCheck.colPage')}</th>
                      <th className="px-3 py-2 font-semibold">{t('preflightCheck.colPixels')}</th>
                      <th className="px-3 py-2 font-semibold">{t('preflightCheck.colPlaced')}</th>
                      <th className="px-3 py-2 font-semibold">{t('preflightCheck.colDpi')}</th>
                      <th className="px-3 py-2 font-semibold">{t('preflightCheck.colColor')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.images.slice(0, 200).map((image, index) => {
                      const low = image.dpi !== null && !image.isMask && image.dpi < report.minImageDpi && image.widthPx > 16 && image.heightPx > 16;
                      return (
                        <tr key={index} className="border-t border-[hsl(var(--color-border))] text-[hsl(var(--color-foreground))]">
                          <td className="px-3 py-2">{image.page}</td>
                          <td className="px-3 py-2 whitespace-nowrap">{image.widthPx} × {image.heightPx}</td>
                          <td className="px-3 py-2 whitespace-nowrap">
                            {image.placedWidthPt === null || image.placedHeightPt === null
                              ? t('preflightCheck.notDetermined')
                              : `${Math.round((image.placedWidthPt / 72) * 25.4)} × ${Math.round((image.placedHeightPt / 72) * 25.4)} mm`}
                          </td>
                          <td className={`px-3 py-2 whitespace-nowrap ${low ? 'font-semibold text-red-700' : ''}`}>
                            {image.dpi === null ? t('preflightCheck.notDetermined') : image.dpi}
                          </td>
                          <td className="px-3 py-2">{image.colorSpace}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {report.images.length > 200 && (
                <p className={`px-4 py-2 text-xs ${mutedText}`}>{t('preflightCheck.imagesTruncated', { shown: 200, count: report.images.length })}</p>
              )}
            </details>
          )}

          <Card variant="default" className="p-4 bg-[hsl(var(--color-muted))]">
            <p className="text-sm font-semibold text-[hsl(var(--color-foreground))] mb-1">{t('preflightCheck.limitsTitle')}</p>
            <ul className={`list-disc pl-5 text-xs space-y-1 ${mutedText}`}>
              {report.limitations.map(line => <li key={line}>{line}</li>)}
            </ul>
          </Card>
        </>
      )}
    </div>
  );
}

export default PreflightCheckTool;

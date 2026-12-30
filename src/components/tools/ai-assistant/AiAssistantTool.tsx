'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import {
  AlertTriangle,
  Bot,
  CalendarDays,
  CheckCircle2,
  Download,
  EyeOff,
  FileText,
  Languages,
  ListChecks,
  ListTree,
  Plug,
  Send,
  Settings2,
  ShieldAlert,
  Square,
  Trash2,
  User,
  X,
} from 'lucide-react';
import { FileUploader } from '../FileUploader';
import { ProcessingProgress } from '../ProcessingProgress';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { saveBlobFile } from '@/lib/tauri-bridge';
import { extractPdfPages, totalCharacters, type LoadedPdfText, type PageText } from '@/lib/ai-assistant/text';
import {
  buildIndex,
  buildSystemPrompt,
  findPII,
  formatPageRanges,
  offlineAnswer,
  parseRedactionList,
  selectContext,
  splitCitations,
  taskPrompt,
  type BM25Index,
  type OfflineLabels,
  type QuickTask,
  type RedactionSuggestion,
} from '@/lib/ai-assistant/retrieval';
import {
  CLAUDE_MODEL_SUGGESTIONS,
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_OLLAMA_MODEL,
  DEFAULT_OLLAMA_URL,
  ProviderError,
  listOllamaModels,
  streamClaude,
  streamOllama,
  type ChatMessage,
} from '@/lib/ai-assistant/providers';

export interface AiAssistantToolProps {
  className?: string;
}

type EngineId = 'offline' | 'claude' | 'ollama';

interface AssistantSettings {
  engine: EngineId;
  claudeModel: string;
  rememberKey: boolean;
  ollamaUrl: string;
  ollamaModel: string;
  claudeBudget: number;
  ollamaBudget: number;
  translateLanguage: string;
}

const DEFAULT_SETTINGS: AssistantSettings = {
  engine: 'offline',
  claudeModel: DEFAULT_CLAUDE_MODEL,
  rememberKey: false,
  ollamaUrl: DEFAULT_OLLAMA_URL,
  ollamaModel: DEFAULT_OLLAMA_MODEL,
  claudeBudget: 120000,
  ollamaBudget: 10000,
  translateLanguage: 'English',
};

const SETTINGS_KEY = 'pdfcraft_ai_assistant_settings';
const API_KEY_STORAGE = 'pdfcraft_ai_assistant_claude_key';

interface UiMessage {
  id: number;
  role: 'user' | 'assistant';
  /** Text shown in the chat */
  content: string;
  /** Text sent to the model (differs from `content` for built-in tasks) */
  apiContent?: string;
  engine?: EngineId;
  pagesSent?: number[];
  sentComplete?: boolean;
  redactions?: RedactionSuggestion[];
  notice?: string;
  error?: string;
  streaming?: boolean;
}

const fieldClass =
  'w-full rounded-lg border border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] px-3 py-2 text-sm text-[hsl(var(--color-foreground))] placeholder:text-[hsl(var(--color-muted-foreground))] focus:outline-none focus:ring-2 focus:ring-[hsl(var(--color-ring))] disabled:opacity-60';
const labelClass = 'block text-sm font-medium text-[hsl(var(--color-foreground))] mb-1';
const mutedText = 'text-[hsl(var(--color-muted-foreground))]';

function clampBudget(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(2000000, Math.max(2000, Math.round(value)));
}

/* ------------------------------------------------------------------ */
/* Safe, minimal Markdown rendering with clickable citations           */
/* ------------------------------------------------------------------ */

function Inline({ text, onCite }: { text: string; onCite: (page: number) => void }) {
  const nodes: React.ReactNode[] = [];
  splitCitations(text).forEach((segment, i) => {
    if (segment.type === 'citation') {
      const pages = segment.pages ?? [];
      const first = pages[0];
      nodes.push(
        <button
          key={`c${i}`}
          type="button"
          onClick={() => first !== undefined && onCite(first)}
          className="inline-flex items-center mx-0.5 px-1.5 py-0.5 rounded-md text-xs font-medium align-baseline bg-[hsl(var(--color-primary)/0.12)] text-[hsl(var(--color-primary))] hover:bg-[hsl(var(--color-primary)/0.22)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--color-ring))]"
        >
          p. {formatPageRanges(pages)}
        </button>
      );
      return;
    }
    segment.text.split(/(\*\*[^*\n]+\*\*)/g).forEach((part, j) => {
      if (!part) return;
      if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
        nodes.push(<strong key={`b${i}-${j}`}>{part.slice(2, -2)}</strong>);
      } else {
        nodes.push(<React.Fragment key={`t${i}-${j}`}>{part}</React.Fragment>);
      }
    });
  });
  return <>{nodes}</>;
}

type Block =
  | { type: 'p'; lines: string[] }
  | { type: 'h'; text: string }
  | { type: 'ul'; items: string[] }
  | { type: 'table'; rows: string[][] };

function parseBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  let current: Block | null = null;
  const push = (b: Block) => {
    blocks.push(b);
    current = b;
  };
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd();
    if (!line.trim()) {
      current = null;
      continue;
    }
    const trimmed = line.trim();
    if (/^#{1,6}\s+/.test(trimmed)) {
      blocks.push({ type: 'h', text: trimmed.replace(/^#{1,6}\s+/, '') });
      current = null;
      continue;
    }
    if (trimmed.startsWith('|') && trimmed.length > 1) {
      const cells = trimmed
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split(/(?<!\\)\|/)
        .map((c) => c.trim().replace(/\\\|/g, '|'));
      if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue; // separator row
      const active = current as Block | null;
      if (active && active.type === 'table') active.rows.push(cells);
      else push({ type: 'table', rows: [cells] });
      continue;
    }
    const bullet = trimmed.match(/^(?:[-*\u2022]|\d+[.)])\s+(.*)$/);
    if (bullet) {
      const active = current as Block | null;
      if (active && active.type === 'ul') active.items.push(bullet[1]);
      else push({ type: 'ul', items: [bullet[1]] });
      continue;
    }
    const active = current as Block | null;
    if (active && active.type === 'p') active.lines.push(line);
    else push({ type: 'p', lines: [line] });
  }
  return blocks;
}

function RichText({ text, onCite }: { text: string; onCite: (page: number) => void }) {
  const blocks = useMemo(() => parseBlocks(text), [text]);
  return (
    <div className="space-y-2 text-sm leading-relaxed break-words">
      {blocks.map((block, i) => {
        if (block.type === 'h') {
          return (
            <div key={i} className="font-semibold">
              <Inline text={block.text} onCite={onCite} />
            </div>
          );
        }
        if (block.type === 'ul') {
          return (
            <ul key={i} className="list-disc pl-5 space-y-1">
              {block.items.map((item, j) => (
                <li key={j}>
                  <Inline text={item} onCite={onCite} />
                </li>
              ))}
            </ul>
          );
        }
        if (block.type === 'table') {
          const [head, ...body] = block.rows;
          return (
            <div key={i} className="overflow-x-auto">
              <table className="min-w-full text-xs sm:text-sm border border-[hsl(var(--color-border))] rounded-lg">
                <thead className="bg-[hsl(var(--color-muted))]">
                  <tr>
                    {head.map((cell, j) => (
                      <th key={j} className="px-2 py-1.5 text-left font-medium border-b border-[hsl(var(--color-border))]">
                        <Inline text={cell} onCite={onCite} />
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {body.map((row, r) => (
                    <tr key={r} className="border-t border-[hsl(var(--color-border))] align-top">
                      {row.map((cell, j) => (
                        <td key={j} className="px-2 py-1.5">
                          <Inline text={cell} onCite={onCite} />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        return (
          <p key={i} className="whitespace-pre-wrap">
            <Inline text={block.lines.join('\n')} onCite={onCite} />
          </p>
        );
      })}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Component                                                           */
/* ------------------------------------------------------------------ */

export function AiAssistantTool({ className = '' }: AiAssistantToolProps) {
  const t = useTranslations('common');

  const [file, setFile] = useState<File | null>(null);
  const [pages, setPages] = useState<PageText[]>([]);
  const [index, setIndex] = useState<BM25Index | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadProgress, setLoadProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const [settings, setSettings] = useState<AssistantSettings>(DEFAULT_SETTINGS);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [showSettings, setShowSettings] = useState(true);
  const [ollamaTest, setOllamaTest] = useState<{ state: 'idle' | 'testing' | 'ok' | 'error'; message?: string }>({ state: 'idle' });

  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [translatePage, setTranslatePage] = useState(1);

  const [viewPage, setViewPage] = useState<number | null>(null);
  const [thumbnail, setThumbnail] = useState<string | null>(null);

  const docRef = useRef<LoadedPdfText | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const nextId = useRef(1);
  const loadToken = useRef(0);
  const chatEndRef = useRef<HTMLDivElement>(null);
  const pagePanelRef = useRef<HTMLDivElement>(null);

  /* ---------- settings persistence ---------- */
  useEffect(() => {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<AssistantSettings>;
        const engine: EngineId = parsed.engine === 'claude' || parsed.engine === 'ollama' ? parsed.engine : 'offline';
        const merged = { ...DEFAULT_SETTINGS, ...parsed, engine };
        setSettings(merged);
        if (merged.rememberKey) setApiKey(localStorage.getItem(API_KEY_STORAGE) ?? '');
      }
    } catch {
      // defaults
    }
    setSettingsLoaded(true);
  }, []);

  useEffect(() => {
    if (!settingsLoaded) return;
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
      if (settings.rememberKey && apiKey) localStorage.setItem(API_KEY_STORAGE, apiKey);
      else localStorage.removeItem(API_KEY_STORAGE);
    } catch {
      // storage unavailable
    }
  }, [settings, apiKey, settingsLoaded]);

  useEffect(
    () => () => {
      abortRef.current?.abort();
      docRef.current?.destroy();
    },
    []
  );

  useEffect(() => {
    chatEndRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  }, [messages]);

  const patchSettings = (patch: Partial<AssistantSettings>) => setSettings((s) => ({ ...s, ...patch }));

  /* ---------- document loading ---------- */
  const handleFile = useCallback(
    async (files: File[]) => {
      const selected = files[0];
      if (!selected) return;
      const token = ++loadToken.current;
      docRef.current?.destroy();
      docRef.current = null;
      setFile(selected);
      setPages([]);
      setIndex(null);
      setMessages([]);
      setViewPage(null);
      setError(null);
      setLoading(true);
      setLoadProgress(0);
      try {
        const loaded = await extractPdfPages(
          selected,
          (done, total) => {
            if (loadToken.current === token) setLoadProgress((done / total) * 100);
          },
          () => loadToken.current !== token
        );
        if (loadToken.current !== token) {
          loaded.destroy();
          return;
        }
        docRef.current = loaded;
        setPages(loaded.pages);
        setIndex(buildIndex(loaded.pages));
        setTranslatePage(1);
      } catch (err) {
        if (loadToken.current === token) {
          setError(t('aiAssistant.errorLoad', { message: err instanceof Error ? err.message : String(err) }));
          setFile(null);
        }
      } finally {
        if (loadToken.current === token) setLoading(false);
      }
    },
    [t]
  );

  const clearDocument = () => {
    loadToken.current++;
    abortRef.current?.abort();
    docRef.current?.destroy();
    docRef.current = null;
    setFile(null);
    setPages([]);
    setIndex(null);
    setMessages([]);
    setViewPage(null);
    setError(null);
    setLoading(false);
  };

  const charCount = useMemo(() => totalCharacters(pages), [pages]);
  const hasText = charCount > 0;
  const ready = !!file && !loading && !!index;

  /* ---------- page viewer ---------- */
  const openPage = useCallback(
    (page: number) => {
      if (page < 1 || page > pages.length) return;
      setViewPage(page);
      setTimeout(() => pagePanelRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' }), 50);
    },
    [pages.length]
  );

  useEffect(() => {
    setThumbnail(null);
    if (viewPage === null || !docRef.current) return;
    let cancelled = false;
    docRef.current
      .renderThumbnail(viewPage, 420)
      .then((url) => {
        if (!cancelled) setThumbnail(url);
      })
      .catch(() => {
        // The thumbnail is optional; the page text is still shown.
      });
    return () => {
      cancelled = true;
    };
  }, [viewPage]);

  /* ---------- labels ---------- */
  const offlineLabels: OfflineLabels = useMemo(
    () => ({
      summaryHeading: t('aiAssistant.offlineSummaryHeading'),
      keyPointsHeading: t('aiAssistant.offlineKeyPointsHeading'),
      actionItemsHeading: t('aiAssistant.offlineActionItemsHeading'),
      factsHeading: t('aiAssistant.offlineFactsHeading'),
      passagesHeading: t('aiAssistant.offlinePassagesHeading'),
      noText: t('aiAssistant.noText'),
      noMatch: t('aiAssistant.offlineNoMatch'),
      noActionItems: t('aiAssistant.offlineNoActionItems'),
      noFacts: t('aiAssistant.offlineNoFacts'),
      typeDate: t('aiAssistant.typeDate'),
      typeAmount: t('aiAssistant.typeAmount'),
      typeParty: t('aiAssistant.typeParty'),
      colType: t('aiAssistant.colType'),
      colValue: t('aiAssistant.colValue'),
      colContext: t('aiAssistant.colContext'),
      colPage: t('aiAssistant.colPage'),
    }),
    [t]
  );

  const reasonLabel = (reason: string): string => {
    switch (reason) {
      case 'email':
        return t('aiAssistant.pii_email');
      case 'phone':
        return t('aiAssistant.pii_phone');
      case 'iban':
        return t('aiAssistant.pii_iban');
      case 'card':
        return t('aiAssistant.pii_card');
      case 'nationalId':
        return t('aiAssistant.pii_nationalId');
      case 'dateOfBirth':
        return t('aiAssistant.pii_dateOfBirth');
      default:
        return reason;
    }
  };

  const engineName = (engine: EngineId): string =>
    engine === 'claude' ? t('aiAssistant.engineClaude') : engine === 'ollama' ? t('aiAssistant.engineOllama') : t('aiAssistant.engineOffline');

  const describeError = (err: unknown, engine: EngineId): string => {
    if (!(err instanceof ProviderError)) return err instanceof Error ? err.message : String(err);
    const detail = err.detail ? ` (${err.detail})` : '';
    switch (err.kind) {
      case 'auth':
        return t('aiAssistant.error_auth');
      case 'permission':
        return (engine === 'ollama' ? t('aiAssistant.error_permission_ollama') : t('aiAssistant.error_permission')) + detail;
      case 'billing':
        return t('aiAssistant.error_billing') + detail;
      case 'rate_limit':
        return t('aiAssistant.error_rate_limit');
      case 'overloaded':
        return t('aiAssistant.error_overloaded');
      case 'not_found':
        return (engine === 'ollama' ? t('aiAssistant.error_not_found_ollama') : t('aiAssistant.error_not_found')) + detail;
      case 'too_large':
        return t('aiAssistant.error_too_large');
      case 'bad_request':
        return t('aiAssistant.error_bad_request') + detail;
      case 'server':
        return t('aiAssistant.error_server') + detail;
      case 'network':
        return engine === 'ollama' ? t('aiAssistant.error_network_ollama') : t('aiAssistant.error_network');
      case 'aborted':
        return t('aiAssistant.stopped');
      default:
        return t('aiAssistant.error_unknown') + detail;
    }
  };

  /* ---------- asking ---------- */
  const updateMessage = (id: number, patch: Partial<UiMessage>) =>
    setMessages((list) => list.map((m) => (m.id === id ? { ...m, ...patch } : m)));

  const ask = async (task: QuickTask | 'question', display: string, query = '') => {
    if (!ready || !index || busy) return;
    const engine = settings.engine;
    setError(null);

    if (engine === 'claude' && !apiKey.trim()) {
      setShowSettings(true);
      setError(t('aiAssistant.error_no_key'));
      return;
    }

    const apiContent = task === 'question' ? query : taskPrompt(task, { page: translatePage, language: settings.translateLanguage });
    const userMessage: UiMessage = { id: nextId.current++, role: 'user', content: display, apiContent };
    const answerId = nextId.current++;
    const history = messages;
    setMessages((list) => [...list, userMessage, { id: answerId, role: 'assistant', content: '', engine, streaming: true }]);
    setBusy(true);

    try {
      if (engine === 'offline') {
        if (!hasText) {
          updateMessage(answerId, { content: t('aiAssistant.noText'), streaming: false });
        } else if (task === 'translate') {
          updateMessage(answerId, { content: t('aiAssistant.offlineNoTranslate'), streaming: false });
        } else if (task === 'redactions') {
          const found = findPII(pages);
          updateMessage(answerId, {
            content: found.length > 0 ? t('aiAssistant.redactionsFound', { count: found.length }) : t('aiAssistant.redactionsNone'),
            redactions: found,
            notice: t('aiAssistant.redactionsOfflineNote'),
            streaming: false,
          });
        } else {
          updateMessage(answerId, {
            content: offlineAnswer(task, pages, index, offlineLabels, { query }),
            streaming: false,
          });
        }
        return;
      }

      if (!hasText) {
        updateMessage(answerId, { content: t('aiAssistant.noText'), streaming: false });
        return;
      }

      // Context: for "translate page N" exactly that page; otherwise BM25 selection within the budget.
      const budget =
        engine === 'claude'
          ? clampBudget(settings.claudeBudget, DEFAULT_SETTINGS.claudeBudget)
          : clampBudget(settings.ollamaBudget, DEFAULT_SETTINGS.ollamaBudget);
      let context;
      if (task === 'translate') {
        const page = pages.find((p) => p.page === translatePage);
        const text = (page?.text ?? '').slice(0, budget);
        context = { text: `[Page ${translatePage}]\n${text}`, pages: [translatePage], complete: false, totalPages: pages.length };
      } else {
        context = selectContext(pages, index, task === 'question' ? query : '', budget);
      }
      updateMessage(answerId, { pagesSent: context.pages, sentComplete: context.complete });

      const chat: ChatMessage[] = [];
      for (const m of history) {
        if (m.error || !m.content) continue;
        chat.push({ role: m.role, content: m.role === 'user' ? m.apiContent ?? m.content : m.content });
      }
      // The API needs alternating turns that start with the user.
      const cleaned: ChatMessage[] = [];
      for (const m of chat) {
        const last = cleaned[cleaned.length - 1];
        if (!last && m.role !== 'user') continue;
        if (last && last.role === m.role) cleaned[cleaned.length - 1] = m;
        else cleaned.push(m);
      }
      if (cleaned.length > 0 && cleaned[cleaned.length - 1].role === 'user') cleaned.pop();
      const recent = cleaned.slice(-8);
      while (recent.length > 0 && recent[0].role !== 'user') recent.shift();
      recent.push({ role: 'user', content: apiContent });

      const controller = new AbortController();
      abortRef.current = controller;
      const system = buildSystemPrompt(context, file?.name ?? 'document.pdf');
      const onText = (_delta: string, full: string) => updateMessage(answerId, { content: full });

      const result =
        engine === 'claude'
          ? await streamClaude({
              apiKey: apiKey.trim(),
              model: settings.claudeModel,
              system,
              messages: recent,
              signal: controller.signal,
              onText,
            })
          : await streamOllama({
              baseUrl: settings.ollamaUrl,
              model: settings.ollamaModel,
              system,
              messages: recent,
              signal: controller.signal,
              onText,
            });

      const patch: Partial<UiMessage> = { content: result.text, streaming: false };
      if (result.stopReason === 'refusal') patch.notice = t('aiAssistant.noticeRefusal');
      else if (result.stopReason === 'max_tokens' || result.stopReason === 'length') patch.notice = t('aiAssistant.noticeTruncated');
      if (!result.text && !patch.notice) patch.notice = t('aiAssistant.noticeEmpty');
      if (task === 'redactions') {
        const list = parseRedactionList(result.text);
        patch.redactions = list;
        if (list.length > 0) patch.content = t('aiAssistant.redactionsFound', { count: list.length });
      }
      updateMessage(answerId, patch);
    } catch (err) {
      const aborted = err instanceof ProviderError && err.kind === 'aborted';
      setMessages((list) =>
        list.map((m) =>
          m.id === answerId
            ? aborted
              ? { ...m, streaming: false, notice: t('aiAssistant.stopped') }
              : { ...m, streaming: false, error: describeError(err, engine) }
            : m
        )
      );
    } finally {
      abortRef.current = null;
      setBusy(false);
    }
  };

  const submitQuestion = (e?: React.FormEvent) => {
    e?.preventDefault();
    const question = input.trim();
    if (!question) return;
    setInput('');
    void ask('question', question, question);
  };

  const stop = () => abortRef.current?.abort();

  const testOllama = async () => {
    setOllamaTest({ state: 'testing' });
    try {
      const models = await listOllamaModels({ baseUrl: settings.ollamaUrl });
      setOllamaTest({
        state: 'ok',
        message:
          models.length > 0
            ? t('aiAssistant.ollamaOk', { models: models.slice(0, 8).join(', ') })
            : t('aiAssistant.ollamaOkNoModels'),
      });
    } catch (err) {
      setOllamaTest({ state: 'error', message: describeError(err, 'ollama') });
    }
  };

  /* ---------- export ---------- */
  const exportMarkdown = async () => {
    const lines: string[] = [`# ${t('aiAssistant.exportTitle', { name: file?.name ?? '' })}`, ''];
    for (const m of messages) {
      if (m.role === 'user') {
        lines.push(`## ${t('aiAssistant.you')}`, '', m.content, '');
        continue;
      }
      lines.push(`## ${t('aiAssistant.assistant')}${m.engine ? ` (${engineName(m.engine)})` : ''}`, '');
      if (m.content) lines.push(m.content, '');
      if (m.redactions && m.redactions.length > 0) {
        lines.push(`| ${t('aiAssistant.colText')} | ${t('aiAssistant.colPage')} | ${t('aiAssistant.colReason')} |`, '| --- | --- | --- |');
        for (const r of m.redactions) lines.push(`| ${r.text.replace(/\|/g, '\\|')} | ${r.page} | ${reasonLabel(r.reason).replace(/\|/g, '\\|')} |`);
        lines.push('');
      }
      if (m.pagesSent && m.pagesSent.length > 0) {
        lines.push(`_${t('aiAssistant.pagesSent', { pages: formatPageRanges(m.pagesSent) })}_`, '');
      }
      if (m.notice) lines.push(`_${m.notice}_`, '');
      if (m.error) lines.push(`_${m.error}_`, '');
    }
    const base = (file?.name ?? 'document').replace(/\.pdf$/i, '');
    try {
      await saveBlobFile(new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' }), `${base}-assistant.md`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  /* ---------- render ---------- */
  const quickActions: { task: QuickTask; label: string; icon: React.ReactNode }[] = [
    { task: 'summary', label: t('aiAssistant.taskSummary'), icon: <FileText className="w-4 h-4" aria-hidden="true" /> },
    { task: 'keyPoints', label: t('aiAssistant.taskKeyPoints'), icon: <ListTree className="w-4 h-4" aria-hidden="true" /> },
    { task: 'actionItems', label: t('aiAssistant.taskActionItems'), icon: <ListChecks className="w-4 h-4" aria-hidden="true" /> },
    { task: 'facts', label: t('aiAssistant.taskFacts'), icon: <CalendarDays className="w-4 h-4" aria-hidden="true" /> },
    { task: 'redactions', label: t('aiAssistant.taskRedactions'), icon: <EyeOff className="w-4 h-4" aria-hidden="true" /> },
  ];

  const engines: { id: EngineId; title: string; description: string }[] = [
    { id: 'offline', title: t('aiAssistant.engineOffline'), description: t('aiAssistant.engineOfflineDesc') },
    { id: 'claude', title: t('aiAssistant.engineClaude'), description: t('aiAssistant.engineClaudeDesc') },
    { id: 'ollama', title: t('aiAssistant.engineOllama'), description: t('aiAssistant.engineOllamaDesc') },
  ];

  const settingsPanel = (
    <Card variant="default" size="lg" className="rounded-2xl space-y-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-base font-semibold text-[hsl(var(--color-foreground))]">
          <Settings2 className="w-4 h-4 text-[hsl(var(--color-primary))]" aria-hidden="true" />
          {t('aiAssistant.engineTitle')}
        </h3>
        <Button variant="ghost" size="sm" onClick={() => setShowSettings((v) => !v)} aria-expanded={showSettings}>
          {showSettings ? t('aiAssistant.hideSettings') : `${engineName(settings.engine)} · ${t('aiAssistant.showSettings')}`}
        </Button>
      </div>

      {showSettings && (
        <>
          <div role="radiogroup" aria-label={t('aiAssistant.engineTitle')} className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {engines.map((engine) => {
              const active = settings.engine === engine.id;
              return (
                <button
                  key={engine.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={busy}
                  onClick={() => patchSettings({ engine: engine.id })}
                  className={`text-left rounded-xl border-2 p-3 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--color-ring))] ${
                    active
                      ? 'border-[hsl(var(--color-primary))] bg-[hsl(var(--color-primary)/0.06)]'
                      : 'border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))] hover:bg-[hsl(var(--color-muted))]'
                  }`}
                >
                  <div className="text-sm font-semibold text-[hsl(var(--color-foreground))]">{engine.title}</div>
                  <div className={`text-xs mt-1 ${mutedText}`}>{engine.description}</div>
                </button>
              );
            })}
          </div>

          {settings.engine === 'claude' && (
            <div className="space-y-3">
              <div className="flex items-start gap-2 p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-sm dark:bg-amber-950/20 dark:border-amber-900 dark:text-amber-200">
                <ShieldAlert className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                <span>{t('aiAssistant.privacyClaude')}</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="ai-key" className={labelClass}>
                    {t('aiAssistant.apiKey')}
                  </label>
                  <input
                    id="ai-key"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    className={fieldClass}
                    placeholder="sk-ant-..."
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                  />
                  <label className="mt-2 flex items-start gap-2 text-xs text-[hsl(var(--color-foreground))]">
                    <input
                      type="checkbox"
                      className="mt-0.5 h-4 w-4 accent-[hsl(var(--color-primary))]"
                      checked={settings.rememberKey}
                      onChange={(e) => patchSettings({ rememberKey: e.target.checked })}
                    />
                    <span>{t('aiAssistant.rememberKey')}</span>
                  </label>
                </div>
                <div>
                  <label htmlFor="ai-claude-model" className={labelClass}>
                    {t('aiAssistant.model')}
                  </label>
                  <input
                    id="ai-claude-model"
                    type="text"
                    list="ai-claude-models"
                    spellCheck={false}
                    className={fieldClass}
                    value={settings.claudeModel}
                    onChange={(e) => patchSettings({ claudeModel: e.target.value })}
                  />
                  <datalist id="ai-claude-models">
                    {CLAUDE_MODEL_SUGGESTIONS.map((m) => (
                      <option key={m} value={m} />
                    ))}
                  </datalist>
                  <label htmlFor="ai-claude-budget" className={`${labelClass} mt-3`}>
                    {t('aiAssistant.budget')}
                  </label>
                  <input
                    id="ai-claude-budget"
                    type="number"
                    min={2000}
                    step={1000}
                    className={fieldClass}
                    value={settings.claudeBudget}
                    onChange={(e) => patchSettings({ claudeBudget: Number(e.target.value) })}
                  />
                </div>
              </div>
              <p className={`text-xs ${mutedText}`}>{t('aiAssistant.budgetHint')}</p>
            </div>
          )}

          {settings.engine === 'ollama' && (
            <div className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label htmlFor="ai-ollama-url" className={labelClass}>
                    {t('aiAssistant.ollamaUrl')}
                  </label>
                  <input
                    id="ai-ollama-url"
                    type="text"
                    spellCheck={false}
                    className={fieldClass}
                    value={settings.ollamaUrl}
                    onChange={(e) => {
                      patchSettings({ ollamaUrl: e.target.value });
                      setOllamaTest({ state: 'idle' });
                    }}
                  />
                </div>
                <div>
                  <label htmlFor="ai-ollama-model" className={labelClass}>
                    {t('aiAssistant.model')}
                  </label>
                  <input
                    id="ai-ollama-model"
                    type="text"
                    spellCheck={false}
                    className={fieldClass}
                    value={settings.ollamaModel}
                    onChange={(e) => patchSettings({ ollamaModel: e.target.value })}
                  />
                </div>
                <div>
                  <label htmlFor="ai-ollama-budget" className={labelClass}>
                    {t('aiAssistant.budget')}
                  </label>
                  <input
                    id="ai-ollama-budget"
                    type="number"
                    min={2000}
                    step={1000}
                    className={fieldClass}
                    value={settings.ollamaBudget}
                    onChange={(e) => patchSettings({ ollamaBudget: Number(e.target.value) })}
                  />
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="outline" size="sm" onClick={() => void testOllama()} loading={ollamaTest.state === 'testing'}>
                  <Plug className="w-4 h-4 mr-1.5" aria-hidden="true" />
                  {t('aiAssistant.testConnection')}
                </Button>
                {ollamaTest.state === 'ok' && (
                  <span className="inline-flex items-start gap-1 text-sm text-green-700 dark:text-green-400">
                    <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                    {ollamaTest.message}
                  </span>
                )}
                {ollamaTest.state === 'error' && (
                  <span className="inline-flex items-start gap-1 text-sm text-red-700 dark:text-red-400">
                    <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                    {ollamaTest.message}
                  </span>
                )}
              </div>
              <p className={`text-xs ${mutedText}`}>{t('aiAssistant.ollamaHint')}</p>
            </div>
          )}

          {settings.engine === 'offline' && <p className={`text-xs ${mutedText}`}>{t('aiAssistant.offlineHint')}</p>}
        </>
      )}
    </Card>
  );

  const viewedText = viewPage !== null ? pages.find((p) => p.page === viewPage)?.text ?? '' : '';

  return (
    <div className={`space-y-6 ${className}`.trim()}>
      {error && (
        <div
          role="alert"
          className="flex items-start gap-2 p-4 rounded-xl bg-red-50 border border-red-200 text-red-700 text-sm dark:bg-red-950/20 dark:border-red-900 dark:text-red-300"
        >
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span className="break-words">{error}</span>
        </div>
      )}

      {settingsPanel}

      {!file && (
        <FileUploader
          accept={['application/pdf']}
          multiple={false}
          onFilesSelected={(files) => void handleFile(files)}
          onError={setError}
          label={t('aiAssistant.uploadLabel')}
          description={t('aiAssistant.uploadDescription')}
        />
      )}

      {file && loading && (
        <ProcessingProgress progress={loadProgress} status="processing" message={t('aiAssistant.reading')} onCancel={clearDocument} />
      )}

      {file && !loading && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className={`${viewPage !== null ? 'lg:col-span-7' : 'lg:col-span-12'} space-y-4 min-w-0`}>
            <Card variant="default" size="lg" className="rounded-2xl space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-sm font-semibold text-[hsl(var(--color-foreground))]">
                    <FileText className="w-4 h-4 shrink-0 text-[hsl(var(--color-primary))]" aria-hidden="true" />
                    <span className="truncate">{file.name}</span>
                  </div>
                  <div className={`text-xs mt-0.5 ${mutedText}`}>
                    {t('aiAssistant.docInfo', { pages: pages.length, chars: charCount.toLocaleString() })}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  <Button variant="ghost" size="sm" onClick={() => void exportMarkdown()} disabled={messages.length === 0 || busy}>
                    <Download className="w-4 h-4 mr-1.5" aria-hidden="true" />
                    {t('aiAssistant.exportMarkdown')}
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setMessages([])} disabled={messages.length === 0 || busy}>
                    <Trash2 className="w-4 h-4 mr-1.5" aria-hidden="true" />
                    {t('aiAssistant.clearChat')}
                  </Button>
                  <Button variant="ghost" size="sm" onClick={clearDocument}>
                    <X className="w-4 h-4 mr-1.5" aria-hidden="true" />
                    {t('aiAssistant.closeDocument')}
                  </Button>
                </div>
              </div>

              {!hasText && (
                <div className="flex items-start gap-2 p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-sm dark:bg-amber-950/20 dark:border-amber-900 dark:text-amber-200">
                  <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                  <span>{t('aiAssistant.noText')}</span>
                </div>
              )}

              <div className="flex flex-wrap gap-2">
                {quickActions.map((action) => (
                  <Button
                    key={action.task}
                    variant="outline"
                    size="sm"
                    disabled={!ready || busy}
                    onClick={() => void ask(action.task, action.label)}
                  >
                    <span className="mr-1.5">{action.icon}</span>
                    {action.label}
                  </Button>
                ))}
              </div>

              <div className="flex flex-wrap items-end gap-2 rounded-xl bg-[hsl(var(--color-muted))] p-3">
                <div className="w-24">
                  <label htmlFor="ai-tr-page" className="block text-xs font-medium text-[hsl(var(--color-foreground))] mb-1">
                    {t('aiAssistant.translatePage')}
                  </label>
                  <input
                    id="ai-tr-page"
                    type="number"
                    min={1}
                    max={Math.max(1, pages.length)}
                    className={fieldClass}
                    value={translatePage}
                    onChange={(e) => setTranslatePage(Math.min(Math.max(1, Number(e.target.value) || 1), Math.max(1, pages.length)))}
                  />
                </div>
                <div className="flex-1 min-w-[8rem]">
                  <label htmlFor="ai-tr-lang" className="block text-xs font-medium text-[hsl(var(--color-foreground))] mb-1">
                    {t('aiAssistant.translateInto')}
                  </label>
                  <input
                    id="ai-tr-lang"
                    type="text"
                    list="ai-languages"
                    className={fieldClass}
                    value={settings.translateLanguage}
                    onChange={(e) => patchSettings({ translateLanguage: e.target.value })}
                  />
                  <datalist id="ai-languages">
                    {['English', 'Urdu', 'Arabic', 'French', 'German', 'Spanish', 'Chinese', 'Japanese', 'Hindi', 'Portuguese', 'Turkish', 'Russian'].map((l) => (
                      <option key={l} value={l} />
                    ))}
                  </datalist>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!ready || busy}
                  onClick={() =>
                    void ask(
                      'translate',
                      t('aiAssistant.taskTranslate', { page: translatePage, language: settings.translateLanguage || 'English' })
                    )
                  }
                >
                  <Languages className="w-4 h-4 mr-1.5" aria-hidden="true" />
                  {t('aiAssistant.translateButton')}
                </Button>
              </div>
            </Card>

            <Card variant="default" size="lg" className="rounded-2xl">
              <div className="space-y-4 max-h-[60vh] overflow-y-auto pr-1" aria-live="polite">
                {messages.length === 0 && <p className={`text-sm ${mutedText}`}>{t('aiAssistant.emptyChat')}</p>}
                {messages.map((m) => (
                  <div key={m.id} className={`flex gap-2 ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                    {m.role === 'assistant' && (
                      <div className="shrink-0 w-8 h-8 rounded-full flex items-center justify-center bg-[hsl(var(--color-primary)/0.12)] text-[hsl(var(--color-primary))]">
                        <Bot className="w-4 h-4" aria-hidden="true" />
                      </div>
                    )}
                    <div
                      className={`min-w-0 max-w-[88%] rounded-2xl px-3.5 py-2.5 ${
                        m.role === 'user'
                          ? 'bg-[hsl(var(--color-primary))] text-[hsl(var(--color-primary-foreground))]'
                          : 'bg-[hsl(var(--color-muted))] text-[hsl(var(--color-foreground))] border border-[hsl(var(--color-border))]'
                      }`}
                    >
                      {m.role === 'user' ? (
                        <p className="text-sm whitespace-pre-wrap break-words">{m.content}</p>
                      ) : (
                        <div className="space-y-2">
                          {m.content && <RichText text={m.content} onCite={openPage} />}
                          {m.streaming && !m.content && (
                            <p className={`text-sm animate-pulse ${mutedText}`}>
                              {m.engine === 'offline' ? t('aiAssistant.working') : t('aiAssistant.thinking')}
                            </p>
                          )}
                          {m.redactions && m.redactions.length > 0 && (
                            <div className="overflow-x-auto">
                              <table className="min-w-full text-xs sm:text-sm border border-[hsl(var(--color-border))] bg-[hsl(var(--color-card))]">
                                <thead className="bg-[hsl(var(--color-muted))]">
                                  <tr className="text-left">
                                    <th className="px-2 py-1.5 font-medium">{t('aiAssistant.colText')}</th>
                                    <th className="px-2 py-1.5 font-medium">{t('aiAssistant.colPage')}</th>
                                    <th className="px-2 py-1.5 font-medium">{t('aiAssistant.colReason')}</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {m.redactions.map((r, i) => (
                                    <tr key={i} className="border-t border-[hsl(var(--color-border))] align-top">
                                      <td className="px-2 py-1.5 font-mono break-all">{r.text}</td>
                                      <td className="px-2 py-1.5 whitespace-nowrap">
                                        <button
                                          type="button"
                                          onClick={() => openPage(r.page)}
                                          className="px-1.5 py-0.5 rounded-md text-xs font-medium bg-[hsl(var(--color-primary)/0.12)] text-[hsl(var(--color-primary))] hover:bg-[hsl(var(--color-primary)/0.22)]"
                                        >
                                          p. {r.page}
                                        </button>
                                      </td>
                                      <td className="px-2 py-1.5">{reasonLabel(r.reason)}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          )}
                          {m.error && (
                            <p className="flex items-start gap-1.5 text-sm text-red-700 dark:text-red-400">
                              <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                              <span className="break-words">{m.error}</span>
                            </p>
                          )}
                          {m.notice && <p className={`text-xs italic ${mutedText}`}>{m.notice}</p>}
                          {m.engine && m.engine !== 'offline' && m.pagesSent && m.pagesSent.length > 0 && (
                            <p className={`text-xs ${mutedText}`}>
                              {m.sentComplete
                                ? t('aiAssistant.pagesSentAll', { engine: engineName(m.engine), count: m.pagesSent.length })
                                : t('aiAssistant.pagesSentPartial', {
                                    engine: engineName(m.engine),
                                    pages: formatPageRanges(m.pagesSent),
                                    total: pages.length,
                                  })}
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                    {m.role === 'user' && (
                      <div className="shrink-0 w-8 h-8 rounded-full flex items-center justify-center bg-[hsl(var(--color-secondary))] text-[hsl(var(--color-secondary-foreground))]">
                        <User className="w-4 h-4" aria-hidden="true" />
                      </div>
                    )}
                  </div>
                ))}
                <div ref={chatEndRef} />
              </div>

              <form onSubmit={submitQuestion} className="mt-4 flex items-end gap-2">
                <label htmlFor="ai-question" className="sr-only">
                  {t('aiAssistant.questionLabel')}
                </label>
                <textarea
                  id="ai-question"
                  rows={2}
                  className={`${fieldClass} resize-none`}
                  placeholder={
                    settings.engine === 'offline' ? t('aiAssistant.placeholderOffline') : t('aiAssistant.placeholderModel')
                  }
                  value={input}
                  disabled={!ready}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      submitQuestion();
                    }
                  }}
                />
                {busy && settings.engine !== 'offline' ? (
                  <Button type="button" variant="secondary" onClick={stop} aria-label={t('aiAssistant.stop')}>
                    <Square className="w-4 h-4 sm:mr-1.5" aria-hidden="true" />
                    <span className="hidden sm:inline">{t('aiAssistant.stop')}</span>
                  </Button>
                ) : (
                  <Button type="submit" variant="primary" disabled={!ready || busy || !input.trim()} aria-label={t('aiAssistant.send')}>
                    <Send className="w-4 h-4 sm:mr-1.5" aria-hidden="true" />
                    <span className="hidden sm:inline">{t('aiAssistant.send')}</span>
                  </Button>
                )}
              </form>
              <p className={`mt-2 text-xs ${mutedText}`}>
                {settings.engine === 'claude'
                  ? t('aiAssistant.footerClaude')
                  : settings.engine === 'ollama'
                    ? t('aiAssistant.footerOllama')
                    : t('aiAssistant.footerOffline')}
              </p>
            </Card>
          </div>

          {viewPage !== null && (
            <div ref={pagePanelRef} className="lg:col-span-5 min-w-0">
              <Card variant="default" size="lg" className="rounded-2xl lg:sticky lg:top-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-base font-semibold text-[hsl(var(--color-foreground))]">
                    {t('aiAssistant.pageTitle', { page: viewPage, total: pages.length })}
                  </h3>
                  <div className="flex items-center gap-1">
                    <Button variant="ghost" size="sm" disabled={viewPage <= 1} onClick={() => openPage(viewPage - 1)} aria-label={t('aiAssistant.prevPage')}>
                      ‹
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={viewPage >= pages.length}
                      onClick={() => openPage(viewPage + 1)}
                      aria-label={t('aiAssistant.nextPage')}
                    >
                      ›
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => setViewPage(null)} aria-label={t('aiAssistant.closePage')}>
                      <X className="w-4 h-4" aria-hidden="true" />
                    </Button>
                  </div>
                </div>
                {thumbnail && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={thumbnail}
                    alt={t('aiAssistant.pageTitle', { page: viewPage, total: pages.length })}
                    className="w-full max-h-[45vh] object-contain rounded-lg border border-[hsl(var(--color-border))] bg-white"
                  />
                )}
                <div className="max-h-[40vh] overflow-y-auto rounded-lg border border-[hsl(var(--color-border))] bg-[hsl(var(--color-muted))] p-3">
                  {viewedText ? (
                    <p className="text-sm whitespace-pre-wrap break-words text-[hsl(var(--color-foreground))]">{viewedText}</p>
                  ) : (
                    <p className={`text-sm ${mutedText}`}>{t('aiAssistant.pageNoText')}</p>
                  )}
                </div>
              </Card>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default AiAssistantTool;

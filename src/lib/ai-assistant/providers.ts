/**
 * AI Assistant - streaming model clients
 *
 * Two optional engines, both called straight from the browser:
 *  - Claude API (the user's own key): POST https://api.anthropic.com/v1/messages, SSE stream
 *  - Ollama (local model):            POST {baseUrl}/api/chat, NDJSON stream
 *
 * Every function takes an injectable `fetch` so tests can fake the streams.
 */

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export type ProviderErrorKind =
  | 'auth'
  | 'permission'
  | 'billing'
  | 'rate_limit'
  | 'overloaded'
  | 'not_found'
  | 'too_large'
  | 'bad_request'
  | 'server'
  | 'network'
  | 'aborted'
  | 'unknown';

export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  readonly status?: number;
  /** Raw detail from the server, when it sent one */
  readonly detail?: string;

  constructor(kind: ProviderErrorKind, message: string, status?: number, detail?: string) {
    super(message);
    this.name = 'ProviderError';
    this.kind = kind;
    this.status = status;
    this.detail = detail;
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface StreamResult {
  text: string;
  /** Why generation stopped, when the provider reports it (e.g. end_turn, max_tokens, refusal) */
  stopReason?: string;
}

/* ------------------------------------------------------------------ */
/* Stream parsers                                                      */
/* ------------------------------------------------------------------ */

export interface SSEEvent {
  event: string;
  data: string;
}

/**
 * Incremental Server-Sent-Events parser. Feed it decoded text in arbitrary
 * pieces (chunks may end mid-line or mid-event); complete events are emitted
 * on the blank line that terminates them. Call `flush()` at end of stream.
 */
export function createSSEParser(onEvent: (event: SSEEvent) => void) {
  let buffer = '';
  let eventName = '';
  let dataLines: string[] = [];

  const dispatch = () => {
    if (dataLines.length > 0) onEvent({ event: eventName || 'message', data: dataLines.join('\n') });
    eventName = '';
    dataLines = [];
  };

  const handleLine = (line: string) => {
    if (line === '') {
      dispatch();
      return;
    }
    if (line.startsWith(':')) return; // comment / keep-alive
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventName = value;
    else if (field === 'data') dataLines.push(value);
  };

  return {
    feed(chunk: string) {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.search(/\r\n|\n|\r/)) !== -1) {
        // A lone "\r" at the very end may be the first half of "\r\n": wait for more.
        if (buffer[newline] === '\r' && newline === buffer.length - 1) break;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + (buffer.startsWith('\r\n', newline) ? 2 : 1));
        handleLine(line);
      }
    },
    flush() {
      if (buffer) {
        handleLine(buffer.replace(/\r$/, ''));
        buffer = '';
      }
      dispatch();
    },
  };
}

/**
 * Incremental newline-delimited-JSON parser; lines may be split across
 * chunks. Lines that are not valid JSON are reported through `onInvalid`.
 */
export function createNDJSONParser(onValue: (value: unknown) => void, onInvalid?: (line: string) => void) {
  let buffer = '';
  const handleLine = (raw: string) => {
    const line = raw.trim();
    if (!line) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      onInvalid?.(line);
      return;
    }
    onValue(value);
  };
  return {
    feed(chunk: string) {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        handleLine(line);
      }
    },
    flush() {
      const rest = buffer;
      buffer = '';
      handleLine(rest);
    },
  };
}

/** Read a streamed body as text pieces (falls back to the whole body). */
async function readTextStream(response: Response, onChunk: (text: string) => void): Promise<void> {
  const body = response.body;
  if (!body || typeof body.getReader !== 'function') {
    onChunk(await response.text());
    return;
  }
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) onChunk(decoder.decode(value, { stream: true }));
    }
    const tail = decoder.decode();
    if (tail) onChunk(tail);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

function isAbort(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError';
}

async function doFetch(fetchImpl: FetchLike, url: string, init: RequestInit, networkMessage: string): Promise<Response> {
  try {
    return await fetchImpl(url, init);
  } catch (err) {
    if (isAbort(err)) throw new ProviderError('aborted', 'The request was cancelled.');
    throw new ProviderError('network', networkMessage, undefined, err instanceof Error ? err.message : undefined);
  }
}

/* ------------------------------------------------------------------ */
/* Claude API                                                          */
/* ------------------------------------------------------------------ */

export const ANTHROPIC_MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
export const ANTHROPIC_VERSION = '2023-06-01';
export const DEFAULT_CLAUDE_MODEL = 'claude-sonnet-5-6';
export const CLAUDE_MODEL_SUGGESTIONS = ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5'] as const;
export const DEFAULT_CLAUDE_MAX_TOKENS = 16000;

export interface ClaudeRequestOptions {
  apiKey: string;
  model?: string;
  system: string;
  messages: ChatMessage[];
  maxTokens?: number;
  fetch?: FetchLike;
  signal?: AbortSignal;
  onText?: (delta: string, fullText: string) => void;
  url?: string;
}

/** Map an Anthropic error (HTTP status and/or `error.type`) to a readable error. */
export function mapClaudeError(status: number | undefined, type?: string, detail?: string): ProviderError {
  const suffix = detail ? ` (${detail})` : '';
  if (status === 401 || type === 'authentication_error') {
    return new ProviderError('auth', 'The API key was rejected. Check that it is a valid Anthropic API key.', status, detail);
  }
  if (status === 402 || type === 'billing_error') {
    return new ProviderError('billing', `There is a billing problem with this Anthropic account${suffix}.`, status, detail);
  }
  if (status === 403 || type === 'permission_error') {
    return new ProviderError('permission', `This API key is not allowed to do that${suffix}.`, status, detail);
  }
  if (status === 404 || type === 'not_found_error') {
    return new ProviderError('not_found', `The model was not found or is not available to this account${suffix}.`, status, detail);
  }
  if (status === 413 || type === 'request_too_large') {
    return new ProviderError('too_large', 'The request is too large. Lower the amount of document text sent.', status, detail);
  }
  if (status === 429 || type === 'rate_limit_error') {
    return new ProviderError('rate_limit', 'Rate limit reached. Wait a moment and try again.', status, detail);
  }
  if (status === 529 || type === 'overloaded_error') {
    return new ProviderError('overloaded', 'Claude is temporarily overloaded. Try again in a few seconds.', status, detail);
  }
  if (status === 400 || type === 'invalid_request_error') {
    return new ProviderError('bad_request', `The request was not accepted${suffix}.`, status, detail);
  }
  if ((status !== undefined && status >= 500) || type === 'api_error' || type === 'timeout_error') {
    return new ProviderError('server', `The Anthropic service had a problem${suffix}. Try again.`, status, detail);
  }
  return new ProviderError('unknown', `Unexpected response${status ? ` (HTTP ${status})` : ''}${suffix}.`, status, detail);
}

interface AnthropicErrorBody {
  error?: { type?: string; message?: string };
}

async function claudeErrorFromResponse(response: Response): Promise<ProviderError> {
  let type: string | undefined;
  let detail: string | undefined;
  try {
    const raw = await response.text();
    try {
      const body = JSON.parse(raw) as AnthropicErrorBody;
      type = body.error?.type;
      detail = body.error?.message;
    } catch {
      detail = raw.slice(0, 300) || undefined;
    }
  } catch {
    // no body
  }
  return mapClaudeError(response.status, type, detail);
}

/** Build the request exactly as it is sent (exported for tests and transparency). */
export function buildClaudeRequest(options: ClaudeRequestOptions): { url: string; init: RequestInit } {
  return {
    url: options.url ?? ANTHROPIC_MESSAGES_URL,
    init: {
      method: 'POST',
      headers: {
        'x-api-key': options.apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
        'anthropic-dangerous-direct-browser-access': 'true',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: options.model?.trim() || DEFAULT_CLAUDE_MODEL,
        max_tokens: options.maxTokens ?? DEFAULT_CLAUDE_MAX_TOKENS,
        system: options.system,
        messages: options.messages.map((m) => ({ role: m.role, content: m.content })),
        stream: true,
      }),
      signal: options.signal,
    },
  };
}

/** Send a streaming Messages request and collect the text deltas. */
export async function streamClaude(options: ClaudeRequestOptions): Promise<StreamResult> {
  if (!options.apiKey.trim()) {
    throw new ProviderError('auth', 'Enter your Anthropic API key first.');
  }
  const fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
  const { url, init } = buildClaudeRequest(options);
  const response = await doFetch(
    fetchImpl,
    url,
    init,
    'Could not reach api.anthropic.com. Check your internet connection.'
  );
  if (!response.ok) throw await claudeErrorFromResponse(response);

  let text = '';
  let stopReason: string | undefined;
  let streamError: ProviderError | null = null;

  const parser = createSSEParser(({ data }) => {
    if (streamError) return;
    let payload: {
      type?: string;
      delta?: { type?: string; text?: string; stop_reason?: string | null };
      error?: { type?: string; message?: string };
    };
    try {
      payload = JSON.parse(data);
    } catch {
      return; // ignore malformed keep-alives
    }
    switch (payload.type) {
      case 'content_block_delta':
        if (payload.delta?.type === 'text_delta' && typeof payload.delta.text === 'string') {
          text += payload.delta.text;
          options.onText?.(payload.delta.text, text);
        }
        break;
      case 'message_delta':
        if (payload.delta?.stop_reason) stopReason = payload.delta.stop_reason;
        break;
      case 'error':
        streamError = mapClaudeError(undefined, payload.error?.type, payload.error?.message);
        break;
      default:
        break; // message_start, content_block_start/stop, ping, message_stop, thinking deltas...
    }
  });

  try {
    await readTextStream(response, (chunk) => parser.feed(chunk));
    parser.flush();
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    if (isAbort(err)) throw new ProviderError('aborted', 'The request was cancelled.');
    throw new ProviderError('network', 'The connection was interrupted while receiving the answer.', undefined, err instanceof Error ? err.message : undefined);
  }
  if (streamError) throw streamError;
  return { text, stopReason };
}

/* ------------------------------------------------------------------ */
/* Ollama                                                              */
/* ------------------------------------------------------------------ */

export const DEFAULT_OLLAMA_URL = 'http://localhost:11434';
export const DEFAULT_OLLAMA_MODEL = 'llama3.2';

export interface OllamaRequestOptions {
  baseUrl?: string;
  model?: string;
  /** Sent as the first message with role "system" */
  system?: string;
  messages: ChatMessage[];
  fetch?: FetchLike;
  signal?: AbortSignal;
  onText?: (delta: string, fullText: string) => void;
}

export function normalizeBaseUrl(baseUrl?: string): string {
  const trimmed = (baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return DEFAULT_OLLAMA_URL;
  return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

const OLLAMA_NETWORK_MESSAGE =
  'Could not reach Ollama. Make sure it is running and that this site is allowed to call it (OLLAMA_ORIGINS).';

async function ollamaErrorFromResponse(response: Response, model: string): Promise<ProviderError> {
  let detail: string | undefined;
  try {
    const raw = await response.text();
    try {
      detail = (JSON.parse(raw) as { error?: string }).error ?? raw.slice(0, 300);
    } catch {
      detail = raw.slice(0, 300) || undefined;
    }
  } catch {
    // no body
  }
  if (response.status === 404) {
    return new ProviderError('not_found', `Ollama does not have the model "${model}". Pull it first (ollama pull ${model}).`, 404, detail);
  }
  if (response.status === 403) {
    return new ProviderError('permission', 'Ollama refused the request from this origin. Set OLLAMA_ORIGINS to allow it.', 403, detail);
  }
  if (response.status === 400) {
    return new ProviderError('bad_request', `Ollama did not accept the request${detail ? ` (${detail})` : ''}.`, 400, detail);
  }
  if (response.status >= 500) {
    return new ProviderError('server', `Ollama reported an error${detail ? ` (${detail})` : ''}.`, response.status, detail);
  }
  return new ProviderError('unknown', `Unexpected response from Ollama (HTTP ${response.status}).`, response.status, detail);
}

export function buildOllamaRequest(options: OllamaRequestOptions): { url: string; init: RequestInit } {
  const messages: { role: string; content: string }[] = [];
  if (options.system) messages.push({ role: 'system', content: options.system });
  for (const m of options.messages) messages.push({ role: m.role, content: m.content });
  return {
    url: `${normalizeBaseUrl(options.baseUrl)}/api/chat`,
    init: {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: options.model?.trim() || DEFAULT_OLLAMA_MODEL, messages, stream: true }),
      signal: options.signal,
    },
  };
}

/** Chat with a local Ollama model, streaming NDJSON. */
export async function streamOllama(options: OllamaRequestOptions): Promise<StreamResult> {
  const fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
  const model = options.model?.trim() || DEFAULT_OLLAMA_MODEL;
  const { url, init } = buildOllamaRequest(options);
  const response = await doFetch(fetchImpl, url, init, OLLAMA_NETWORK_MESSAGE);
  if (!response.ok) throw await ollamaErrorFromResponse(response, model);

  let text = '';
  let stopReason: string | undefined;
  let streamError: ProviderError | null = null;

  const parser = createNDJSONParser((value) => {
    if (streamError || !value || typeof value !== 'object') return;
    const line = value as { message?: { content?: string }; done?: boolean; done_reason?: string; error?: string };
    if (typeof line.error === 'string') {
      streamError = new ProviderError('server', `Ollama reported an error (${line.error}).`, undefined, line.error);
      return;
    }
    const delta = line.message?.content;
    if (typeof delta === 'string' && delta) {
      text += delta;
      options.onText?.(delta, text);
    }
    if (line.done) stopReason = line.done_reason ?? 'stop';
  });

  try {
    await readTextStream(response, (chunk) => parser.feed(chunk));
    parser.flush();
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    if (isAbort(err)) throw new ProviderError('aborted', 'The request was cancelled.');
    throw new ProviderError('network', 'The connection to Ollama was interrupted.', undefined, err instanceof Error ? err.message : undefined);
  }
  if (streamError) throw streamError;
  return { text, stopReason };
}

/** "Test connection": list the models installed in Ollama (GET /api/tags). */
export async function listOllamaModels(opts: { baseUrl?: string; fetch?: FetchLike; signal?: AbortSignal } = {}): Promise<string[]> {
  const fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init));
  const response = await doFetch(
    fetchImpl,
    `${normalizeBaseUrl(opts.baseUrl)}/api/tags`,
    { method: 'GET', signal: opts.signal },
    OLLAMA_NETWORK_MESSAGE
  );
  if (!response.ok) throw await ollamaErrorFromResponse(response, '');
  try {
    const body = (await response.json()) as { models?: { name?: string }[] };
    return (body.models ?? []).map((m) => m.name).filter((n): n is string => typeof n === 'string');
  } catch {
    throw new ProviderError('unknown', 'Ollama answered, but not with a model list.');
  }
}

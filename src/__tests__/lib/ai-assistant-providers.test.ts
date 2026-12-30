import { describe, it, expect, vi } from 'vitest';
import {
  ANTHROPIC_MESSAGES_URL,
  DEFAULT_CLAUDE_MODEL,
  ProviderError,
  buildClaudeRequest,
  createNDJSONParser,
  createSSEParser,
  listOllamaModels,
  mapClaudeError,
  normalizeBaseUrl,
  streamClaude,
  streamOllama,
  type FetchLike,
  type SSEEvent,
} from '@/lib/ai-assistant/providers';

/** A Response-like object whose body streams the given string pieces. */
function streamResponse(pieces: string[], status = 200): Response {
  const encoder = new TextEncoder();
  let i = 0;
  const body = {
    getReader() {
      return {
        async read() {
          if (i < pieces.length) return { done: false, value: encoder.encode(pieces[i++]) };
          return { done: true, value: undefined };
        },
        releaseLock() {},
      };
    },
  };
  return {
    ok: status >= 200 && status < 300,
    status,
    body,
    text: async () => pieces.join(''),
    json: async () => JSON.parse(pieces.join('')),
  } as unknown as Response;
}

function jsonResponse(status: number, payload: unknown): Response {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return {
    ok: status >= 200 && status < 300,
    status,
    body: null,
    text: async () => raw,
    json: async () => JSON.parse(raw),
  } as unknown as Response;
}

/** Await a promise that must reject with a ProviderError. */
async function failure(promise: Promise<unknown>): Promise<ProviderError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(ProviderError);
    return err as ProviderError;
  }
  throw new Error('Expected the call to fail');
}

const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const textDelta = (text: string) =>
  sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });

const CLAUDE_STREAM =
  sse('message_start', { type: 'message_start', message: { id: 'msg_1' } }) +
  sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }) +
  sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hidden' } }) +
  sse('ping', { type: 'ping' }) +
  textDelta('The total is ') +
  textDelta('PKR 5,000 [p. 2]') +
  textDelta(' — naïve ✓') +
  sse('content_block_stop', { type: 'content_block_stop', index: 0 }) +
  sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 9 } }) +
  sse('message_stop', { type: 'message_stop' });

/** Split a string into pieces of n UTF-8 *bytes* worth of characters, cutting anywhere. */
function slices(text: string, n: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += n) out.push(text.slice(i, i + n));
  return out;
}

describe('createSSEParser', () => {
  it('parses events fed in one piece', () => {
    const events: SSEEvent[] = [];
    const parser = createSSEParser((e) => events.push(e));
    parser.feed('event: a\ndata: {"x":1}\n\n: comment\ndata: plain\n\n');
    expect(events).toEqual([
      { event: 'a', data: '{"x":1}' },
      { event: 'message', data: 'plain' },
    ]);
  });

  it('handles chunks split mid-line, mid-field and mid-terminator', () => {
    const input = 'event: a\ndata: {"x":1}\n\nevent: b\ndata: line1\ndata: line2\n\n';
    for (let size = 1; size <= 9; size++) {
      const events: SSEEvent[] = [];
      const parser = createSSEParser((e) => events.push(e));
      slices(input, size).forEach((piece) => parser.feed(piece));
      parser.flush();
      expect(events).toEqual([
        { event: 'a', data: '{"x":1}' },
        { event: 'b', data: 'line1\nline2' },
      ]);
    }
  });

  it('supports CRLF line endings, including a split between CR and LF', () => {
    const events: SSEEvent[] = [];
    const parser = createSSEParser((e) => events.push(e));
    parser.feed('event: a\r');
    parser.feed('\ndata: 1\r\n\r');
    parser.feed('\n');
    expect(events).toEqual([{ event: 'a', data: '1' }]);
  });

  it('flush emits a final event that has no trailing blank line', () => {
    const events: SSEEvent[] = [];
    const parser = createSSEParser((e) => events.push(e));
    parser.feed('data: last');
    expect(events).toEqual([]);
    parser.flush();
    expect(events).toEqual([{ event: 'message', data: 'last' }]);
  });
});

describe('createNDJSONParser', () => {
  it('parses lines split across chunks and reports invalid lines', () => {
    const values: unknown[] = [];
    const invalid: string[] = [];
    const parser = createNDJSONParser((v) => values.push(v), (l) => invalid.push(l));
    parser.feed('{"a":1}\n{"b"');
    parser.feed(':2}\n\nnot json\n{"c":');
    parser.feed('3}');
    expect(values).toEqual([{ a: 1 }, { b: 2 }]);
    parser.flush();
    expect(values).toEqual([{ a: 1 }, { b: 2 }, { c: 3 }]);
    expect(invalid).toEqual(['not json']);
  });
});

describe('streamClaude', () => {
  it('sends the documented request shape and headers', async () => {
    const fetchMock = vi.fn<FetchLike>(async () => streamResponse([CLAUDE_STREAM]));
    await streamClaude({
      apiKey: 'sk-ant-test',
      system: 'SYSTEM',
      messages: [{ role: 'user', content: 'Hi' }],
      fetch: fetchMock,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(url).toBe(ANTHROPIC_MESSAGES_URL);
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({
      'x-api-key': 'sk-ant-test',
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
      'content-type': 'application/json',
    });
    const body = JSON.parse(init?.body as string);
    expect(body).toEqual({
      model: 'claude-sonnet-5-6',
      max_tokens: 16000,
      system: 'SYSTEM',
      messages: [{ role: 'user', content: 'Hi' }],
      stream: true,
    });
    expect(DEFAULT_CLAUDE_MODEL).toBe('claude-sonnet-5-6');
  });

  it('uses a custom model, max tokens and abort signal', () => {
    const controller = new AbortController();
    const { init } = buildClaudeRequest({
      apiKey: 'k',
      model: '  claude-haiku-5-5 ',
      maxTokens: 1234,
      system: '',
      messages: [],
      signal: controller.signal,
    });
    const body = JSON.parse(init.body as string);
    expect(body.model).toBe('claude-haiku-5-5');
    expect(body.max_tokens).toBe(1234);
    expect(init.signal).toBe(controller.signal);
  });

  it('collects text deltas, ignores thinking/ping events and reports the stop reason', async () => {
    const deltas: string[] = [];
    const result = await streamClaude({
      apiKey: 'k',
      system: '',
      messages: [{ role: 'user', content: 'q' }],
      fetch: async () => streamResponse([CLAUDE_STREAM]),
      onText: (d) => deltas.push(d),
    });
    expect(result.text).toBe('The total is PKR 5,000 [p. 2] — naïve ✓');
    expect(result.stopReason).toBe('end_turn');
    expect(deltas).toEqual(['The total is ', 'PKR 5,000 [p. 2]', ' — naïve ✓']);
  });

  it('gives the same result however the stream is chunked', async () => {
    for (const size of [1, 2, 3, 7, 16, 61]) {
      const seen: string[] = [];
      const result = await streamClaude({
        apiKey: 'k',
        system: '',
        messages: [{ role: 'user', content: 'q' }],
        fetch: async () => streamResponse(slices(CLAUDE_STREAM, size)),
        onText: (_d, full) => seen.push(full),
      });
      expect(result.text).toBe('The total is PKR 5,000 [p. 2] — naïve ✓');
      expect(seen[seen.length - 1]).toBe(result.text);
    }
  });

  it('decodes multi-byte characters split across byte chunks', async () => {
    const bytes = new TextEncoder().encode(textDelta('€ß✓'));
    let i = 0;
    const response = {
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          read: async () => (i < bytes.length ? { done: false, value: bytes.slice(i, ++i) } : { done: true, value: undefined }),
          releaseLock() {},
        }),
      },
    } as unknown as Response;
    const result = await streamClaude({ apiKey: 'k', system: '', messages: [], fetch: async () => response });
    expect(result.text).toBe('€ß✓');
  });

  it('surfaces a refusal stop reason', async () => {
    const stream = sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'refusal' } });
    const result = await streamClaude({ apiKey: 'k', system: '', messages: [], fetch: async () => streamResponse([stream]) });
    expect(result).toEqual({ text: '', stopReason: 'refusal' });
  });

  it.each([
    [401, 'authentication_error', 'auth'],
    [402, 'billing_error', 'billing'],
    [403, 'permission_error', 'permission'],
    [404, 'not_found_error', 'not_found'],
    [413, 'request_too_large', 'too_large'],
    [429, 'rate_limit_error', 'rate_limit'],
    [529, 'overloaded_error', 'overloaded'],
    [400, 'invalid_request_error', 'bad_request'],
    [500, 'api_error', 'server'],
  ])('maps HTTP %i (%s) to "%s"', async (status, type, kind) => {
    const promise = streamClaude({
      apiKey: 'k',
      system: '',
      messages: [],
      fetch: async () => jsonResponse(status, { type: 'error', error: { type, message: 'detail text' } }),
    });
    await expect(promise).rejects.toBeInstanceOf(ProviderError);
    await promise.catch((err: ProviderError) => {
      expect(err.kind).toBe(kind);
      expect(err.status).toBe(status);
      expect(err.detail).toBe('detail text');
      expect(err.message.length).toBeGreaterThan(10);
    });
  });

  it('maps by status alone when the error body is not JSON', async () => {
    const err = await failure(streamClaude({
      apiKey: 'k',
      system: '',
      messages: [],
      fetch: async () => jsonResponse(429, '<html>Too many</html>'),
    }));
    expect(err.kind).toBe('rate_limit');
  });

  it('maps an error event received mid-stream (overloaded)', async () => {
    const stream = textDelta('partial') + sse('error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
    const err = await failure(streamClaude({
      apiKey: 'k',
      system: '',
      messages: [],
      fetch: async () => streamResponse(slices(stream, 5)),
    }));
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.kind).toBe('overloaded');
  });

  it('maps fetch failures to network errors and aborts to "aborted"', async () => {
    const network = await failure(streamClaude({
      apiKey: 'k',
      system: '',
      messages: [],
      fetch: async () => {
        throw new TypeError('Failed to fetch');
      },
    }));
    expect(network.kind).toBe('network');

    const aborted = await failure(streamClaude({
      apiKey: 'k',
      system: '',
      messages: [],
      fetch: async () => {
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      },
    }));
    expect(aborted.kind).toBe('aborted');
  });

  it('refuses to call the API without a key', async () => {
    const fetchMock = vi.fn<FetchLike>();
    const err = await failure(streamClaude({ apiKey: '  ', system: '', messages: [], fetch: fetchMock }));
    expect(err.kind).toBe('auth');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('mapClaudeError falls back to unknown', () => {
    expect(mapClaudeError(418).kind).toBe('unknown');
    expect(mapClaudeError(undefined, 'overloaded_error').kind).toBe('overloaded');
  });
});

describe('Ollama', () => {
  const ndjson = (lines: unknown[]) => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
  const STREAM = ndjson([
    { model: 'llama3.2', message: { role: 'assistant', content: 'Hello' }, done: false },
    { model: 'llama3.2', message: { role: 'assistant', content: ' wörld' }, done: false },
    { model: 'llama3.2', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop' },
  ]);

  it('normalizes base URLs', () => {
    expect(normalizeBaseUrl('')).toBe('http://localhost:11434');
    expect(normalizeBaseUrl('http://localhost:11434///')).toBe('http://localhost:11434');
    expect(normalizeBaseUrl('192.168.1.5:11434')).toBe('http://192.168.1.5:11434');
  });

  it('posts to /api/chat with model, messages (system first) and stream: true', async () => {
    const fetchMock = vi.fn<FetchLike>(async () => streamResponse([STREAM]));
    await streamOllama({
      baseUrl: 'http://localhost:11434/',
      system: 'SYS',
      messages: [{ role: 'user', content: 'Hi' }],
      fetch: fetchMock,
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://localhost:11434/api/chat');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(init?.body as string)).toEqual({
      model: 'llama3.2',
      messages: [
        { role: 'system', content: 'SYS' },
        { role: 'user', content: 'Hi' },
      ],
      stream: true,
    });
  });

  it('streams NDJSON however it is chunked', async () => {
    for (const size of [1, 4, 13, 1000]) {
      const deltas: string[] = [];
      const result = await streamOllama({
        messages: [{ role: 'user', content: 'q' }],
        fetch: async () => streamResponse(slices(STREAM, size)),
        onText: (d) => deltas.push(d),
      });
      expect(result).toEqual({ text: 'Hello wörld', stopReason: 'stop' });
      expect(deltas).toEqual(['Hello', ' wörld']);
    }
  });

  it('handles a final line without a trailing newline', async () => {
    const result = await streamOllama({
      messages: [],
      fetch: async () => streamResponse([STREAM.trimEnd()]),
    });
    expect(result.text).toBe('Hello wörld');
    expect(result.stopReason).toBe('stop');
  });

  it('maps a missing model, a stream error line and a connection failure', async () => {
    const missing = await failure(streamOllama({
      model: 'nope',
      messages: [],
      fetch: async () => jsonResponse(404, { error: 'model "nope" not found' }),
    }));
    expect(missing.kind).toBe('not_found');
    expect(missing.message).toContain('ollama pull nope');

    const midStream = await failure(streamOllama({
      messages: [],
      fetch: async () => streamResponse([ndjson([{ message: { content: 'a' } }, { error: 'out of memory' }])]),
    }));
    expect(midStream.kind).toBe('server');
    expect(midStream.detail).toBe('out of memory');

    const offline = await failure(streamOllama({
      messages: [],
      fetch: async () => {
        throw new TypeError('Failed to fetch');
      },
    }));
    expect(offline.kind).toBe('network');
  });

  it('lists installed models for the connection test', async () => {
    const fetchMock = vi.fn<FetchLike>(async () => jsonResponse(200, { models: [{ name: 'llama3.2:latest' }, { name: 'qwen3' }, {}] }));
    const models = await listOllamaModels({ baseUrl: 'localhost:11434', fetch: fetchMock });
    expect(models).toEqual(['llama3.2:latest', 'qwen3']);
    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:11434/api/tags');
    expect(fetchMock.mock.calls[0][1]?.method).toBe('GET');

    const err = await failure(listOllamaModels({ fetch: async () => jsonResponse(403, 'forbidden') }));
    expect(err.kind).toBe('permission');
  });
});

import { Readable } from 'node:stream';
import { request as undiciRequest, Agent, EnvHttpProxyAgent, Pool } from 'undici';
import { GraphError, fail } from '../errors.js';
import { modelWireSchema, selectionFromWire, validateSelection } from '../model.js';
import { selectionInput, selectionInstructions } from './prompt.js';
import type { ModelExecutor } from '../types.js';

export interface OpenAIExecutorOptions {
  apiKey: string;
  model: string;
  /** Explicit HTTPS API base URL; defaults to https://api.openai.com/v1. */
  baseURL?: string;
  maxOutputBytes?: number;
  /** Trusted transport override; it owns connection setup and must honor the signal. */
  fetch?: typeof globalThis.fetch;
}

function env(...names: string[]): string | undefined {
  return names.map(name => process.env[name]).find(value => value !== undefined && value.trim() !== '');
}

function cancelled(signal: AbortSignal): GraphError {
  return signal.reason instanceof GraphError ? signal.reason : new GraphError('CG_MODEL_CANCELLED', 'match', 'Model request cancelled', 'retry');
}

interface TransportResponse {
  status: number;
  contentType: string | null | undefined;
  body: Response['body'] | ReturnType<typeof Readable.toWeb>;
}

async function readJSON(response: TransportResponse, limit: number, signal: AbortSignal): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) fail('CG_MODEL_OUTPUT_INVALID', 'match', 'Model response has no body', 'retry');
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let count = 0;
  let complete = false;
  try {
    if (signal.aborted) throw cancelled(signal);
    const type = response.contentType?.split(';')[0]?.trim().toLowerCase();
    if (type !== 'application/json' && !type?.endsWith('+json')) fail('CG_MODEL_OUTPUT_INVALID', 'match', 'Model response must be JSON', 'retry');
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) throw cancelled(signal);
      if (done) { complete = true; break; }
      if (!(value instanceof Uint8Array)) fail('CG_MODEL_OUTPUT_INVALID', 'match', 'Model response has invalid body bytes', 'retry');
      count += value.byteLength;
      if (count > limit) fail('CG_MODEL_OUTPUT_TOO_LARGE', 'match', 'Model response envelope exceeds its transport budget', 'narrow_scope');
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!complete) cancel();
    reader.releaseLock();
  }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, count))); }
  catch { fail('CG_MODEL_OUTPUT_INVALID', 'match', 'Model response could not be decoded', 'retry'); }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

async function rejectHTTP(response: TransportResponse, limit: number, signal: AbortSignal): Promise<never> {
  let body: unknown;
  if (response.status === 400) {
    // Only this status needs a diagnostic body to distinguish context exhaustion.
    // A broken error stream must not hold the request open after HTTP has failed.
    try { body = await readJSON(response, limit, AbortSignal.any([signal, AbortSignal.timeout(2000)])); }
    catch { if (signal.aborted) throw cancelled(signal); }
  } else {
    void response.body?.cancel().catch(() => {});
  }
  const code = record(body) && record(body.error) ? body.error.code : undefined;
  if (code === 'context_length_exceeded' || code === 'context_window_exceeded') fail('CG_MODEL_CONTEXT_EXCEEDED', 'match', 'Model context limit exceeded', 'narrow_scope');
  fail('CG_MODEL_UNAVAILABLE', 'match', 'OpenAI request failed; check API access and configuration', 'check_config');
}

function selectionText(response: unknown): string {
  if (record(response) && response.status === 'failed') fail('CG_MODEL_UNAVAILABLE', 'match', 'Model response generation failed', 'retry');
  if (record(response) && response.status === 'cancelled') fail('CG_MODEL_CANCELLED', 'match', 'Model response generation was cancelled', 'retry');
  if (!record(response) || response.status !== 'completed' || response.error !== null) fail('CG_MODEL_OUTPUT_INVALID', 'match', 'Model response must be completed without an error', 'retry');
  if (!Array.isArray(response.output)) fail('CG_MODEL_OUTPUT_INVALID', 'match', 'Model response has an invalid output envelope', 'retry');
  const text: string[] = [];
  let refused = false;
  for (const item of response.output) {
    if (record(item) && item.type === 'reasoning') continue;
    if (!record(item) || item.type !== 'message' || item.status !== 'completed' || item.role !== 'assistant' || !Array.isArray(item.content)) fail('CG_MODEL_OUTPUT_INVALID', 'match', 'Model response has an invalid output envelope', 'retry');
    for (const part of item.content) {
      if (record(part) && part.type === 'output_text' && typeof part.text === 'string') text.push(part.text);
      else if (record(part) && part.type === 'refusal' && typeof part.refusal === 'string') refused = true;
      else fail('CG_MODEL_OUTPUT_INVALID', 'match', 'Model response has invalid message content', 'retry');
    }
  }
  if (refused) fail('CG_MODEL_REFUSED', 'match', 'Model refused the selection request', 'fix_input');
  return text.join('');
}

export function createOpenAIExecutor(options: OpenAIExecutorOptions): ModelExecutor {
  if (!options || typeof options.apiKey !== 'string' || !options.apiKey.trim() || typeof options.model !== 'string' || !options.model.trim()) fail('CG_CONFIG_INVALID', 'config', 'OpenAI requires an explicit API key and model', 'check_config');
  const maximum = options.maxOutputBytes ?? 65536;
  if (!Number.isSafeInteger(maximum) || maximum < 1) fail('CG_CONFIG_INVALID', 'config', 'maxOutputBytes must be a positive safe integer', 'check_config');
  const { apiKey, model, fetch: customFetch } = options;
  if (customFetch !== undefined && typeof customFetch !== 'function') fail('CG_CONFIG_INVALID', 'config', 'OpenAI fetch override must be a function', 'check_config');
  let endpoint: string;
  try {
    const base = options.baseURL === undefined ? 'https://api.openai.com/v1' : options.baseURL;
    if (typeof base !== 'string') throw new Error();
    const url = new URL(base);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error();
    url.pathname = url.pathname.replace(/\/+$/, '') + '/responses';
    endpoint = url.href;
  } catch { fail('CG_CONFIG_INVALID', 'config', 'OpenAI baseURL must be an HTTPS base without credentials, query or fragment', 'check_config'); }
  const envelopeLimit = Math.max(262144, maximum * 8);
  return {
    id: `openai:${model}`,
    async select(request) {
      if (request.signal.aborted) throw cancelled(request.signal);
      let dispatcher: Agent | EnvHttpProxyAgent | undefined;
      let transportSignal: AbortSignal | undefined;
      const abortTransport = () => { void dispatcher?.destroy().catch(() => {}); };
      try {
        const connectionFailure = new AbortController();
        if (!customFetch) {
          const proxy = env('HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy');
          // These options apply to the model request. The proxy CONNECT client and TLS connectors retain their own timeouts.
          const transport = {
            headersTimeout: 0, bodyTimeout: 0,
            factory: (origin: string | URL, opts: object) => new Pool(origin, opts).on('connectionError', () => {
              // A dropped CONNECT can otherwise leave the request queued for immediate reconnect.
              connectionFailure.abort(new GraphError('CG_MODEL_UNAVAILABLE', 'match', 'Model transport connection failed', 'check_config'));
            }),
          };
          dispatcher = proxy ? new EnvHttpProxyAgent({ ...transport, httpProxy: proxy, httpsProxy: proxy, noProxy: env('NO_PROXY', 'no_proxy') ?? '' }) : new Agent(transport);
        }
        if (dispatcher) {
          transportSignal = AbortSignal.any([request.signal, connectionFailure.signal]);
          // Cancel the dispatcher even while a request is still queued behind CONNECT.
          transportSignal.addEventListener('abort', abortTransport, { once: true });
        }
        const signal = transportSignal ?? request.signal;
        const init = {
          method: 'POST', signal, redirect: 'error' as const,
          headers: { authorization: 'Bearer ' + apiKey, accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify({ model, instructions: selectionInstructions, input: selectionInput(request), store: false, text: { format: { type: 'json_schema', name: 'capability_selection', strict: true, schema: modelWireSchema } } }),
        };
        let response: TransportResponse;
        if (customFetch) {
          const result = await customFetch(endpoint, init);
          response = { status: result.status, contentType: result.headers.get('content-type'), body: result.body };
        } else {
          // Request directly, without Fetch's automatic 421 replay or any redirect/retry interceptor.
          const { statusCode, headers, body } = await undiciRequest(endpoint, {
            dispatcher: dispatcher!, method: 'POST', idempotent: false, signal,
            headers: { ...init.headers, 'accept-encoding': 'identity' }, body: init.body,
          });
          const contentType = headers['content-type'];
          response = {
            status: statusCode, contentType: typeof contentType === 'string' ? contentType : undefined,
            body: Readable.toWeb(body, { strategy: { highWaterMark: 0 } }),
          };
        }
        if (signal.aborted) {
          void response.body?.cancel().catch(() => {});
          throw cancelled(signal);
        }
        if (response.status < 200 || response.status >= 300) await rejectHTTP(response, envelopeLimit, signal);
        const result = await readJSON(response, envelopeLimit, signal);
        const text = selectionText(result);
        if (Buffer.byteLength(text, 'utf8') > maximum) fail('CG_MODEL_OUTPUT_TOO_LARGE', 'match', 'Model output exceeds its byte budget', 'narrow_scope');
        let wire: unknown;
        try { wire = JSON.parse(text); } catch { fail('CG_MODEL_OUTPUT_INVALID', 'match', 'Model did not return valid selection JSON', 'retry'); }
        return validateSelection(selectionFromWire(wire, maximum), new Set(request.catalog.map(entry => entry.id)), maximum);
      } catch (error) {
        if (request.signal.aborted) throw cancelled(request.signal);
        if (error instanceof GraphError) throw error;
        fail('CG_MODEL_UNAVAILABLE', 'match', 'OpenAI request failed; check API access and configuration', 'check_config');
      } finally {
        transportSignal?.removeEventListener('abort', abortTransport);
        await dispatcher?.destroy();
      }
    },
  };
}

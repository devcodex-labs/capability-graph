import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as createProxy } from 'node:http';
import { createServer as createHttps } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { CapabilityGraph, GraphError } from '../src/index.js';
import { createOpenAIExecutor } from '../src/adapters/openai.js';

// Public, test-only TLS fixture for 127.0.0.1. Trust it in the child process only.
const key = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgquFM+7UnMUTJhOrM
4ByYBcbCPcn6Kij/W4olntndR9+hRANCAARYPYWogzW2UIwzmZV0t5l3lj7rDXsw
RCDSVidyoTai/ZCVfXQAZB+XJARibohZZfEN35t23bnngr80BBD+OC5k
-----END PRIVATE KEY-----`;
const cert = `-----BEGIN CERTIFICATE-----
MIIBtzCCAV6gAwIBAgIUEaY+SG023uZBTBkhBTuxOE6jiqswCgYIKoZIzj0EAwIw
KTEnMCUGA1UEAwweY2FwYWJpbGl0eS1ncmFwaC1sb29wYmFjay10ZXN0MB4XDTI2
MTEzMDE0MDcyMloXDTM2MTEyNzE0MDcyMlowKTEnMCUGA1UEAwweY2FwYWJpbGl0
eS1ncmFwaC1sb29wYmFjay10ZXN0MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE
WD2FqIM1tlCMM5mVdLeZd5Y+6w17MEQg0lYncqE2ov2QlX10AGQflyQEYm6IWWXx
Dd+bdt2554K/NAQQ/jguZKNkMGIwHQYDVR0OBBYEFA1HKtrgFJB8f5HC70uGVIsc
VPeYMB8GA1UdIwQYMBaAFA1HKtrgFJB8f5HC70uGVIscVPeYMA8GA1UdEQQIMAaH
BH8AAAEwDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNHADBEAiAWDnVQlKJC
O8pyNr/qeUVoEC2jNnzM35glxy/DsvEioAIgNE0CVj5m1qRyYFUhamMPw3CAyRKT
WJfVLsAzuqL4mKE=
-----END CERTIFICATE-----`;

if (process.argv.includes('--https-fixture')) await verifyHTTPS();
else test('OpenAI uses actual HTTPS and CONNECT, with cancellable and bounded response bodies', { timeout: 15000 }, async () => {
  const base = path.resolve(process.env.CG_TEST_DIR!);
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, 'responses-tls-'));
  try {
    const ca = path.join(root, 'test-ca.pem');
    await writeFile(ca, cert);
    await promisify(execFile)(process.execPath, [fileURLToPath(import.meta.url), '--https-fixture'], {
      env: { ...process.env, NODE_EXTRA_CA_CERTS: ca, NODE_TLS_REJECT_UNAUTHORIZED: '1' }, timeout: 12000,
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

function nextEvent(name: string) {
  const bus = channel(name);
  return new Promise<void>(resolve => {
    const listener = () => { bus.unsubscribe(listener); resolve(); };
    bus.subscribe(listener);
  });
}

async function verifyHTTPS(): Promise<void> {
  const clock = createRequire(import.meta.url)('undici/lib/util/timers.js') as { tick(ms: number): void };
  const provider = { providerId: 'acme', name: 'Acme', version: '1', capabilities: [{ id: 'route', name: 'Route', description: 'Test route' }] };
  const wire = { decision: 'selected', ids: ['acme::route'], reason: null, missingInformation: [] };
  const body = JSON.stringify({ status: 'completed', error: null, output: [
    { type: 'reasoning', summary: [] },
    { type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(wire) }] },
  ] });
  const attempts: string[] = [];
  const endpoint = createHttps({ key, cert });
  const proxy = createProxy();
  const tunnelSockets = new Set<Duplex>();
  let connects = 0;
  const exchanges: Array<Promise<{ req: IncomingMessage; res: ServerResponse; body: string }>> = [];
  let receive: ((value: { req: IncomingMessage; res: ServerResponse; body: string }) => void) | undefined;
  endpoint.on('request', async (req, res) => {
    attempts.push(req.url!);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = { req, res, body: Buffer.concat(chunks).toString('utf8') };
    if (receive) { const callback = receive; receive = undefined; callback(request); }
    else { exchanges.push(Promise.resolve(request)); }
  });
  const nextRequest = () => exchanges.shift() ?? new Promise<{ req: IncomingMessage; res: ServerResponse; body: string }>(resolve => { receive = resolve; });
  endpoint.listen(0, '127.0.0.1'); proxy.listen(0, '127.0.0.1');
  await Promise.all([once(endpoint, 'listening'), once(proxy, 'listening')]);
  const authority = '127.0.0.1:' + (endpoint.address() as AddressInfo).port;
  proxy.on('connect', (req, client, head) => {
    connects++;
    assert.equal(req.url, authority);
    assert.equal(req.headers.authorization, undefined);
    const upstream = connect((endpoint.address() as AddressInfo).port, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    tunnelSockets.add(client); tunnelSockets.add(upstream);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    client.on('close', () => { upstream.destroy(); tunnelSockets.delete(client); });
    upstream.on('close', () => { client.destroy(); tunnelSockets.delete(upstream); });
  });
  const json = { 'content-type': 'application/json' };
  for (const name of ['https_proxy', 'HTTP_PROXY', 'http_proxy', 'no_proxy']) delete process.env[name];
  process.env.HTTPS_PROXY = 'http://127.0.0.1:' + (proxy.address() as AddressInfo).port;
  process.env.NO_PROXY = '127.0.0.1';
  const graph = await CapabilityGraph.open({ providers: [{ definition: provider }], model: createOpenAIExecutor({
    apiKey: 'synthetic-loopback', model: 'fixture', baseURL: 'https://' + authority + '/v1', maxOutputBytes: 1024,
  }) });
  try {
    for (const useProxy of [false, true]) {
      if (useProxy) delete process.env.NO_PROXY;
      const match = graph.match({ input: 'choose a route' });
      void match.catch(() => {});
      const { req, res, body: payload } = await nextRequest();
      assert.equal(req.url, '/v1/responses'); assert.equal(req.method, 'POST');
      assert.equal(req.headers.authorization, 'Bearer synthetic-loopback');
      assert.equal(req.headers['accept-encoding'], 'identity');
      const data = JSON.parse(payload);
      assert.equal(data.store, false); assert.equal(data.text.format.strict, true);
      assert.equal(connects, Number(useProxy));
      clock.tick(1000); clock.tick(301000);
      const chunk = nextEvent('undici:request:bodyChunkReceived');
      res.writeHead(200, json).write(body.slice(0, 24));
      await chunk;
      clock.tick(1000); clock.tick(301000);
      res.end(body.slice(24));
      assert.equal((await match).status, 'matched');
    }
    for (const [status, code] of [[503, 'CG_MODEL_UNAVAILABLE'], [200, 'CG_MODEL_OUTPUT_TOO_LARGE']] as const) {
      if (status === 200) process.env.NO_PROXY = '*';
      const failed = assert.rejects(graph.match({ input: 'test failure' }), (error: unknown) => error instanceof GraphError && error.code === code && !error.message.includes('private'));
      const { res } = await nextRequest();
      const disconnected = once(res, 'close');
      res.writeHead(status, json).write(status === 503 ? 'private' : 'x'.repeat(262145));
      // Leave both bodies open and observe the origin socket close.
      await failed; await disconnected;
      assert.equal(res.writableEnded, false);
    }

    for (const status of [421, 307]) {
      const created = channel('undici:request:create');
      const dispatches: string[] = [];
      const observe = (event: unknown) => {
        const { request } = event as { request: { method: string; path: string } };
        if (request.method === 'POST') dispatches.push(request.path);
      };
      created.subscribe(observe);
      try {
        const failed = assert.rejects(graph.match({ input: 'choose a route' }), { code: 'CG_MODEL_UNAVAILABLE', nextAction: 'check_config' });
        const { req, res, body: payload } = await nextRequest();
        assert.equal(req.method, 'POST'); assert.equal(JSON.parse(payload).model, 'fixture');
        res.writeHead(status, status === 307 ? { ...json, location: '/redirect-target' } : json).end('{}');
        await failed;
        assert.deepEqual(dispatches, ['/v1/responses'], `HTTP ${status} must dispatch one POST`);
      } finally { created.unsubscribe(observe); }
    }

    const contextExceeded = assert.rejects(graph.match({ input: 'too much context' }), { code: 'CG_MODEL_CONTEXT_EXCEEDED' });
    const { res: contextError } = await nextRequest();
    contextError.writeHead(400, json).end(JSON.stringify({ error: { code: 'context_length_exceeded' } }));
    await contextExceeded;

    const parent = new AbortController();
    const cancelled = assert.rejects(graph.match({ input: 'hold headers' }, { signal: parent.signal }), { code: 'CG_MODEL_CANCELLED' });
    const { res: waiting } = await nextRequest();
    const disconnected = once(waiting, 'close');
    parent.abort();
    await cancelled; await disconnected;

    const closed = assert.rejects(graph.match({ input: 'hold body' }), { code: 'CG_GRAPH_CLOSED' });
    const { res: partial } = await nextRequest();
    const chunk = nextEvent('undici:request:bodyChunkReceived');
    const partialClosed = once(partial, 'close');
    partial.writeHead(200, json).write('{');
    await chunk;
    await graph.close();
    await closed; await partialClosed;
    assert.deepEqual(attempts, Array(9).fill('/v1/responses'));
    assert.equal(connects, 2);
  } finally {
    await graph.close();
    endpoint.closeAllConnections();
    for (const socket of tunnelSockets) socket.destroy();
    await Promise.all([new Promise(resolve => endpoint.close(resolve)), new Promise(resolve => proxy.close(resolve))]);
  }
}

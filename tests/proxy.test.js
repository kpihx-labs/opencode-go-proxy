'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const proxy = require('../cursor-opencode-proxy.js');

// ---------- Test helpers ----------
const tmpDirs = [];
function writeTmp(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cop-'));
  const p = path.join(dir, 'config.json');
  fs.writeFileSync(p, content);
  tmpDirs.push(dir);
  return p;
}
function makeConfigFile(cfg) { return writeTmp(JSON.stringify(cfg)); }
process.on('exit', () => { for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const VALID = {
  port: 8787,
  baseUrl: 'https://api.example.com/v4',
  apiKey: 'cfg-key',
  session: { strategy: 'auto', header: 'x-opencode-session', staticId: '00000000-0000-4000-8000-000000000000', ttlMs: 7200000 },
  log: { headers: true, body: false },
};

// ---------- Task 1: config loader ----------

test('loadConfig: full config passes validation, env overrides win', () => {
  const cfg = proxy.loadConfig(makeConfigFile(VALID), {
    COP_PORT: '9000', COP_BASE_URL: 'https://env.example.com/v1/', COP_API_KEY: 'env-key',
  });
  assert.equal(cfg.port, 9000);
  assert.equal(cfg.baseUrl, 'https://env.example.com/v1');
  assert.equal(cfg.apiKey, 'env-key');
  assert.equal(cfg.session.strategy, 'auto');
  assert.equal(cfg.log.headers, true);
});

test('loadConfig: file values and defaults without env vars', () => {
  const minimal = { baseUrl: 'https://api.example.com/v4', apiKey: 'k' };
  const cfg = proxy.loadConfig(makeConfigFile(minimal), {});
  assert.equal(cfg.port, 8787);
  assert.equal(cfg.session.strategy, 'auto');
  assert.equal(cfg.session.header, 'x-opencode-session');
  assert.equal(cfg.session.ttlMs, 7200000);
  assert.equal(cfg.log.headers, true);
  assert.equal(cfg.log.body, false);
});

test('loadConfig: invalid JSON throws', () => {
  const file = writeTmp('{ not json');
  assert.throws(() => proxy.loadConfig(file, {}), /invalid JSON/);
});

test('loadConfig: missing required field throws (missing: baseUrl)', () => {
  const file = writeTmp(JSON.stringify({ port: 8787 }));
  assert.throws(() => proxy.loadConfig(file, {}), /missing: baseUrl/);
});

test('loadConfig: invalid strategy throws', () => {
  const bad = { ...VALID, session: { ...VALID.session, strategy: 'bogus' } };
  const file = makeConfigFile(bad);
  assert.throws(() => proxy.loadConfig(file, {}), /session\.strategy/);
});

// ---------- Task 2: pure functions ----------

test('loadConfig: top-level JSON null throws a clear error', () => {
  const file = writeTmp('null');
  assert.throws(() => proxy.loadConfig(file, {}), /must be a JSON object/);
});

test('buildUpstreamPath: /v1/xxx → baseUrl + /xxx', () => {
  assert.equal(proxy.buildUpstreamPath('https://api.example.com/v4', '/v1/chat/completions'), '/v4/chat/completions');
});

test('buildUpstreamPath: baseUrl with /v1 does not produce //v1', () => {
  assert.equal(proxy.buildUpstreamPath('https://api.example.com/v1', '/v1/chat/completions'), '/v1/chat/completions');
});

test('buildUpstreamPath: non-/v1 paths are appended as-is', () => {
  assert.equal(proxy.buildUpstreamPath('https://api.example.com/v4', '/chat/completions'), '/v4/chat/completions');
  assert.equal(proxy.buildUpstreamPath('https://api.example.com/v4', '/models'), '/v4/models');
});

test('buildUpstreamPath: baseUrl at root', () => {
  assert.equal(proxy.buildUpstreamPath('https://api.example.com', '/v1/chat/completions'), '/chat/completions');
});

test('filterHeaders: drops hop-by-hop headers and lowercases names', () => {
  const out = proxy.filterHeaders({
    'Content-Type': 'application/json',
    Connection: 'keep-alive',
    'Transfer-Encoding': 'chunked',
    'x-session-id': 'abc',
  });
  assert.deepEqual(out, { 'content-type': 'application/json', 'x-session-id': 'abc' });
});

test('resolveSession: probe order x-session-id → x-client-session-id → x-request-id', () => {
  const m = proxy.createSessionManager({ strategy: 'auto', header: 'x-opencode-session', staticId: 'sid', ttlMs: 100 });
  const a = proxy.resolveSession(m, { 'x-request-id': 'r1', 'x-client-session-id': 'c1', 'x-session-id': 's1' });
  const b = proxy.resolveSession(m, { 'x-request-id': 'r2', 'x-client-session-id': 'c1' });
  const c = proxy.resolveSession(m, { 'x-request-id': 'r3' });
  assert.equal(a, b);
  assert.notEqual(c, a);
  assert.notEqual(c, b);
});

test('resolveSession: per-request differs each time; static is fixed', () => {
  const m1 = proxy.createSessionManager({ strategy: 'per-request', header: 'x-opencode-session', staticId: 'sid', ttlMs: 100 });
  assert.notEqual(proxy.resolveSession(m1, {}), proxy.resolveSession(m1, {}));
  const m2 = proxy.createSessionManager({ strategy: 'static', header: 'x-opencode-session', staticId: 'fixed-id', ttlMs: 100 });
  assert.equal(proxy.resolveSession(m2, {}), 'fixed-id');
});

test('resolveSession: expired TTL yields a new UUID for the same key', () => {
  const m = proxy.createSessionManager({ strategy: 'auto', header: 'x-opencode-session', staticId: 'sid', ttlMs: 30 });
  const v1 = proxy.resolveSession(m, { 'x-session-id': 's9' });
  m.entries.get('s9').createdAt -= 100;
  const v2 = proxy.resolveSession(m, { 'x-session-id': 's9' });
  assert.notEqual(v1, v2);
});

test('resolveSession: device fallback cf-warp-tag-id reuses one UUID when no session header is present (transitional)', () => {
  const m = proxy.createSessionManager({ strategy: 'auto', header: 'x-opencode-session', staticId: 'sid', ttlMs: 7200000 });
  const a = proxy.resolveSession(m, { 'cf-warp-tag-id': 'dc07968e-c0a8-4601-b979-f98646c67158' });
  const b = proxy.resolveSession(m, { 'cf-warp-tag-id': 'dc07968e-c0a8-4601-b979-f98646c67158' });
  assert.equal(a, b);
});

test('resolveSession: device fallback is ignored when a session header exists (no merging conversations)', () => {
  const m = proxy.createSessionManager({ strategy: 'auto', header: 'x-opencode-session', staticId: 'sid', ttlMs: 7200000 });
  const a = proxy.resolveSession(m, { 'x-session-id': 'A', 'cf-warp-tag-id': 'T' });
  const b = proxy.resolveSession(m, { 'x-session-id': 'B', 'cf-warp-tag-id': 'T' });
  assert.notEqual(a, b);
});

test('resolveSession: auto falls back to a new UUID per request when no probe header is present', () => {
  const m = proxy.createSessionManager({ strategy: 'auto', header: 'x-opencode-session', staticId: 'sid', ttlMs: 7200000 });
  assert.notEqual(proxy.resolveSession(m, { host: 'proxy.example.com' }), proxy.resolveSession(m, { host: 'proxy.example.com' }));
});

test('filterHeaders: host is dropped (Node regenerates it from upstream)', () => {
  const out = proxy.filterHeaders({ Host: 'localhost:8787', 'content-type': 'application/json' });
  assert.deepEqual(out, { 'content-type': 'application/json' });
});

test('buildUpstreamPath: invalid baseUrl throws with context', () => {
  assert.throws(() => proxy.buildUpstreamPath('not a url', '/v1/chat'), /invalid baseUrl/);
});

test('buildUpstreamPath: reqPath exactly /v1 removes the whole prefix (slice semantics locked in)', () => {
  assert.equal(proxy.buildUpstreamPath('https://api.example.com/v4', '/v1'), '/v4');
});

test('resolveSession: ttlMs=1 reuses a hit within the same millisecond', () => {
  const realNow = Date.now;
  Date.now = () => 1700000000000; // frozen clock: with ttlMs=1 a millisecond rollover would flake; pin the boundary
  try {
    const m = proxy.createSessionManager({ strategy: 'auto', header: 'x-opencode-session', staticId: 'sid', ttlMs: 1 });
    const v1 = proxy.resolveSession(m, { 'x-session-id': 'fast' });
    const v2 = proxy.resolveSession(m, { 'x-session-id': 'fast' });
    assert.equal(v1, v2);
  } finally {
    Date.now = realNow;
  }
});

// ---------- Task 3: relay and server (end-to-end) ----------

const http = require('node:http');

function startFakeUpstream(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}
async function getDeadPort() {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
}
function closeSrv(srv) { return new Promise((r) => srv.close(() => r())); }
function startProxy(cfg) {
  return new Promise((resolve) => {
    const srv = proxy.createServer(proxy.createHotReloader(cfg));
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}
function req(port, opts, body) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, ...opts }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('aborted', () => reject(new Error(`client response aborted (status=${res.statusCode}, bytes=${Buffer.concat(chunks).length})`)));
      res.on('error', reject);
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

test('proxyRequest: swaps Authorization, injects session, relays body and path', async (t) => {
  let seen = null;
  const up = await startFakeUpstream((rq, rs) => {
    seen = { url: rq.url, auth: rq.headers.authorization, session: rq.headers['x-opencode-session'], host: rq.headers.host, body: '' };
    rq.on('data', (c) => (seen.body += c));
    rq.on('end', () => { rs.writeHead(200, { 'content-type': 'application/json' }); rs.end('{"ok":true}'); });
  });
  const p = await startProxy({ baseUrl: `http://127.0.0.1:${up.port}/v4`, apiKey: 'up-key', session: VALID.session, log: { headers: false, body: false } });
  t.after(() => closeSrv(p.srv));
  t.after(() => closeSrv(up.srv));
  const res = await req(p.port, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: 'Bearer cursor-key', 'x-session-id': 'cur-1' } }, '{"model":"glm-4.6","messages":[]}');
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), { ok: true });
  assert.equal(seen.url, '/v4/chat/completions');
  assert.equal(seen.auth, 'Bearer up-key');
  assert.ok(/^[0-9a-f-]{36}$/.test(seen.session));
  assert.equal(seen.host, `127.0.0.1:${up.port}`);
  assert.equal(seen.body, '{"model":"glm-4.6","messages":[]}');
});

test('SSE relay: all chunks arrive in order', async (t) => {
  const up = await startFakeUpstream((rq, rs) => {
    rs.writeHead(200, { 'content-type': 'text/event-stream' });
    rs.write('data: {"a":1}\n\n');
    setTimeout(() => rs.write('data: {"a":2}\n\n'), 30);
    setTimeout(() => rs.end('data: [DONE]\n\n'), 60);
  });
  const p = await startProxy({ baseUrl: `http://127.0.0.1:${up.port}/v4`, apiKey: 'k', session: VALID.session, log: { headers: false, body: false } });
  t.after(() => closeSrv(p.srv));
  t.after(() => closeSrv(up.srv));
  const res = await req(p.port, { method: 'POST', path: '/v1/chat/completions', headers: { 'x-session-id': 'sse-1' } }, '{}');
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'text/event-stream');
  const events = res.body.split('\n\n').filter(Boolean);
  assert.deepEqual(events, ['data: {"a":1}', 'data: {"a":2}', 'data: [DONE]']);
});

test('same Cursor session reuses the injected UUID; a new session gets a new one', async (t) => {
  const sessions = [];
  const up = await startFakeUpstream((rq, rs) => { sessions.push(rq.headers['x-opencode-session']); rs.end('ok'); });
  const p = await startProxy({ baseUrl: `http://127.0.0.1:${up.port}`, apiKey: 'k', session: VALID.session, log: { headers: false, body: false } });
  t.after(() => closeSrv(p.srv));
  t.after(() => closeSrv(up.srv));
  await req(p.port, { method: 'POST', path: '/v1/chat/completions', headers: { 'x-session-id': 'same' } }, '{}');
  await req(p.port, { method: 'POST', path: '/v1/chat/completions', headers: { 'x-session-id': 'same' } }, '{}');
  await req(p.port, { method: 'POST', path: '/v1/chat/completions', headers: { 'x-session-id': 'other' } }, '{}');
  assert.equal(sessions[0], sessions[1]);
  assert.notEqual(sessions[2], sessions[0]);
});

test('upstream connection failure → 502 + OpenAI error format', async (t) => {
  const dead = await getDeadPort();
  const p = await startProxy({ baseUrl: `http://127.0.0.1:${dead}`, apiKey: 'k', session: VALID.session, log: { headers: false, body: false } });
  t.after(() => closeSrv(p.srv));
  const res = await req(p.port, { method: 'POST', path: '/v1/chat/completions', headers: {} }, '{}');
  assert.equal(res.status, 502);
  const parsed = JSON.parse(res.body);
  assert.equal(parsed.error.type, 'proxy_error');
  assert.ok(parsed.error.message);
});

test('upstream 4xx/5xx relayed verbatim', async (t) => {
  const up = await startFakeUpstream((rq, rs) => { rs.writeHead(429, { 'content-type': 'application/json' }); rs.end('{"error":{"message":"rate limited","type":"rate_limit"}}'); });
  const p = await startProxy({ baseUrl: `http://127.0.0.1:${up.port}`, apiKey: 'k', session: VALID.session, log: { headers: false, body: false } });
  t.after(() => closeSrv(p.srv));
  t.after(() => closeSrv(up.srv));
  const res = await req(p.port, { method: 'POST', path: '/v1/chat/completions', headers: {} }, '{}');
  assert.equal(res.status, 429);
  assert.equal(JSON.parse(res.body).error.type, 'rate_limit');
});

test('body over 10MB → 413, upstream untouched', async (t) => {
  const dead = await getDeadPort();
  const p = await startProxy({ baseUrl: `http://127.0.0.1:${dead}`, apiKey: 'k', session: VALID.session, log: { headers: false, body: false } });
  t.after(() => closeSrv(p.srv));
  const res = await req(p.port, { method: 'POST', path: '/v1/chat/completions', headers: {} }, 'x'.repeat(10 * 1024 * 1024 + 1));
  assert.equal(res.status, 413);
});

test('log.headers=true prints redacted headers; log.body=true prints the first 2KB of body', async (t) => {
  const logs = [];
  const orig = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  try {
    const up = await startFakeUpstream((rq, rs) => rs.end('ok'));
    const p = await startProxy({ baseUrl: `http://127.0.0.1:${up.port}`, apiKey: 'up-key', session: VALID.session, log: { headers: true, body: true } });
    t.after(() => closeSrv(p.srv));
    t.after(() => closeSrv(up.srv));
    await req(p.port, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: 'Bearer cursor-key', 'x-session-id': 'log-1' } }, '{"q":1}');
  } finally {
    console.log = orig;
  }
  const all = logs.join('\n');
  assert.ok(all.includes('x-session-id'));
  assert.ok(all.includes('log-1'));
  assert.ok(!all.includes('cursor-key'));
  assert.ok(all.includes('{"q":1}'));
  assert.ok(all.includes('upstream=200')); // spec 5.5: one line per request with the upstream status
});

// ---------- quality review fixes ----------

test('loadConfig: invalid baseUrl throws invalid baseUrl (rejected at startup)', () => {
  assert.throws(() => proxy.loadConfig(makeConfigFile({ baseUrl: 'not a url', apiKey: 'k' }), {}), /invalid baseUrl/);
});

test('loadConfig: baseUrl protocol allowlist http:/https:; others throw invalid baseUrl', () => {
  assert.throws(() => proxy.loadConfig(makeConfigFile({ baseUrl: 'ftp://x', apiKey: 'k' }), {}), /invalid baseUrl/);
});

test('loadConfig: invalid baseUrl from env override also throws (both entry points validated)', () => {
  assert.throws(
    () => proxy.loadConfig(makeConfigFile({ ...VALID }), { COP_BASE_URL: 'not a url' }),
    /invalid baseUrl/,
  );
});

test('loadConfig: invalid session.header (contains spaces) throws', () => {
  const bad = { ...VALID, session: { ...VALID.session, header: 'bad header' } };
  assert.throws(() => proxy.loadConfig(makeConfigFile(bad), {}), /session\.header/);
});

test('loadConfig: blank staticId throws', () => {
  const bad = { ...VALID, session: { ...VALID.session, staticId: ' ' } };
  assert.throws(() => proxy.loadConfig(makeConfigFile(bad), {}), /staticId/);
});

test('filterHeaders: Expect: 100-continue is dropped (avoids upstream hanging for 100 Continue)', () => {
  const out = proxy.filterHeaders({ Expect: '100-continue', 'content-type': 'a' });
  assert.equal(out.expect, undefined);
  assert.equal(out['content-type'], 'a');
});

test('invalid baseUrl does not crash startup; first request gets 502 + proxy_error JSON', async (t) => {
  const p = await startProxy({ baseUrl: 'not a url', apiKey: 'k', session: VALID.session, log: { headers: false, body: false } });
  t.after(() => closeSrv(p.srv));
  const res = await req(p.port, { method: 'POST', path: '/v1/chat/completions', headers: {} }, '{}');
  assert.equal(res.status, 502);
  const parsed = JSON.parse(res.body);
  assert.equal(parsed.error.type, 'proxy_error');
  assert.ok(parsed.error.message);
});

test('baseUrl with query: forwarded path has no query (pins Node options.path replacement, prevents regressions)', async (t) => {
  let seen = null;
  const up = await startFakeUpstream((rq, rs) => {
    seen = { url: rq.url };
    rs.end('ok');
  });
  t.after(() => closeSrv(up.srv));
  const p = await startProxy({ baseUrl: `http://127.0.0.1:${up.port}/v4?api-key=SECRET`, apiKey: 'k', session: VALID.session, log: { headers: false, body: false } });
  t.after(() => closeSrv(p.srv));
  await req(p.port, { method: 'POST', path: '/v1/chat/completions', headers: {} }, '{}');
  assert.equal(seen.url, '/v4/chat/completions');
  assert.ok(!seen.url.includes('SECRET'));
});

// ---------- Task 4: hot reload and cleanup ----------

test('applyHotConfig: valid config replaces, invalid keeps old config and session mapping', () => {
  const file = makeConfigFile(VALID);
  const hot = proxy.createHotReloader(proxy.loadConfig(file, {}));
  proxy.resolveSession(hot.sessionMgr, { 'x-session-id': 'keep-me' });
  const uuidBefore = hot.sessionMgr.entries.get('keep-me').uuid;

  const bad = proxy.applyHotConfig(hot, writeTmp(JSON.stringify({ baseUrl: '', apiKey: 'x' })));
  assert.equal(bad.ok, false);
  assert.equal(hot.config.baseUrl, VALID.baseUrl);
  assert.equal(hot.sessionMgr.entries.get('keep-me').uuid, uuidBefore);

  const changed = { ...VALID, apiKey: 'new-key' };
  const good = proxy.applyHotConfig(hot, makeConfigFile(changed));
  assert.equal(good.ok, true);
  assert.equal(hot.config.apiKey, 'new-key');
  assert.equal(hot.sessionMgr.cfg.ttlMs, VALID.session.ttlMs);
});

test('cleanupSessionMap: only removes expired entries and returns the count', () => {
  const m = proxy.createSessionManager({ strategy: 'auto', header: 'h', staticId: 'sid', ttlMs: 1000 });
  proxy.resolveSession(m, { 'x-session-id': 'fresh' });
  proxy.resolveSession(m, { 'x-session-id': 'old' });
  m.entries.get('old').createdAt -= 1000; // exactly ttlMs: now-createdAt >= ttlMs, remove (boundary pinned)
  const removed = proxy.cleanupSessionMap(m);
  assert.equal(removed, 1);
  assert.ok(m.entries.has('fresh'));
  assert.ok(!m.entries.has('old'));
});

test('cleanupSessionMap: entries below ttlMs are kept (< boundary not cleaned)', () => {
  const m = proxy.createSessionManager({ strategy: 'auto', header: 'h', staticId: 'sid', ttlMs: 1000 });
  proxy.resolveSession(m, { 'x-session-id': 'keep' });
  m.entries.get('keep').createdAt -= 1000 - 100; // now-createdAt < ttlMs: keep
  const removed = proxy.cleanupSessionMap(m);
  assert.equal(removed, 0);
  assert.ok(m.entries.has('keep'));
});

// ---------- final review fixes ----------

test('client disconnect → abort the upstream request', async (t) => {
  let upstreamAborted = false;
  // Fake upstream: SSE stream stays open after the first event (never ends).
  // Direct signal of "upstream aborted": rs emits 'close' while writableFinished === false,
  // i.e. the connection was terminated before the response was complete. Normal completion
  // has writableFinished === true, so there is no false positive.
  const up = await startFakeUpstream((rq, rs) => {
    rs.writeHead(200, { 'content-type': 'text/event-stream' });
    rs.write('data: {"a":1}\n\n');
    rs.on('close', () => { if (!rs.writableFinished) upstreamAborted = true; });
  });
  const p = await startProxy({ baseUrl: `http://127.0.0.1:${up.port}/v4`, apiKey: 'k', session: VALID.session, log: { headers: false, body: false } });
  // The upstream response deliberately never ends; force leftover connections closed first,
  // otherwise close() hangs waiting for them
  t.after(() => {
    p.srv.closeAllConnections();
    up.srv.closeAllConnections();
    return Promise.all([closeSrv(p.srv), closeSrv(up.srv)]);
  });
  // Client disconnects immediately after the first chunk (equivalent to Esc in Cursor)
  await new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port: p.port, method: 'POST', path: '/v1/chat/completions', headers: { 'x-session-id': 'abort-1' } }, (res) => {
      res.once('data', () => { r.destroy(); resolve(); });
      res.on('error', () => resolve());
    });
    r.on('error', () => resolve());
    r.end('{}');
  });
  // Poll until the proxy propagates the disconnect upstream (usually tens of ms on loopback)
  for (let i = 0; i < 50 && !upstreamAborted; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(upstreamAborted, true, 'upstream request should be aborted after client disconnect');
});

// ---------- public tunnel + auth: Task 1 config loader ----------

test('loadConfig: auth/tunnel default to disabled (backward compatible)', () => {
  const cfg = proxy.loadConfig(makeConfigFile(VALID), {});
  assert.equal(cfg.auth.enabled, false);
  assert.equal(cfg.auth.header, 'authorization');
  assert.equal(cfg.auth.token, '');
  assert.equal(cfg.tunnel.enabled, false);
  assert.equal(cfg.tunnel.binary, 'cloudflared');
  assert.equal(cfg.tunnel.name, 'cursor-proxy');
  assert.equal(cfg.tunnel.configFile, '');
  assert.equal(cfg.tunnel.restartDelayMs, 5000);
  assert.equal(cfg.log.tunnel, false);
});

test('loadConfig: auth/tunnel fields are parsed', () => {
  const cfg = proxy.loadConfig(makeConfigFile({
    ...VALID,
    auth: { enabled: true, header: 'x-api-token' },
    tunnel: { enabled: true, binary: 'C:/cf/cloudflared.exe', name: 'my-tunnel', configFile: 'C:/cf/config.yml', restartDelayMs: 1000 },
    log: { headers: false, body: false, tunnel: true },
  }), { COP_AUTH_TOKEN: 'tok-from-env' });
  assert.equal(cfg.auth.enabled, true);
  assert.equal(cfg.auth.header, 'x-api-token');
  assert.equal(cfg.auth.token, 'tok-from-env');
  assert.equal(cfg.tunnel.enabled, true);
  assert.equal(cfg.tunnel.binary, 'C:/cf/cloudflared.exe');
  assert.equal(cfg.tunnel.name, 'my-tunnel');
  assert.equal(cfg.tunnel.configFile, 'C:/cf/config.yml');
  assert.equal(cfg.tunnel.restartDelayMs, 1000);
  assert.equal(cfg.log.tunnel, true);
});

test('loadConfig: auth.enabled=true without PROXY_AUTH_TOKEN throws', () => {
  assert.throws(
    () => proxy.loadConfig(makeConfigFile({ ...VALID, auth: { enabled: true } }), {}),
    /PROXY_AUTH_TOKEN/,
  );
});

test('loadConfig: COP_AUTH_TOKEN provides the access token from env', () => {
  const cfg = proxy.loadConfig(makeConfigFile({ ...VALID, auth: { enabled: true } }), { COP_AUTH_TOKEN: 'from-env' });
  assert.equal(cfg.auth.token, 'from-env');
});

test('loadConfig: COP_AUTH_TOKEN makes enabled pass validation (empty file token + env var)', () => {
  const cfg = proxy.loadConfig(makeConfigFile({ ...VALID, auth: { enabled: true } }), { COP_AUTH_TOKEN: 'env-token' });
  assert.equal(cfg.auth.token, 'env-token');
});

test('loadConfig: invalid auth.header (contains spaces) throws', () => {
  assert.throws(
    () => proxy.loadConfig(makeConfigFile({ ...VALID, auth: { header: 'bad header' } }), {}),
    /auth\.header/,
  );
});

test('loadConfig: tunnel.enabled=true with empty name throws', () => {
  assert.throws(
    () => proxy.loadConfig(makeConfigFile({ ...VALID, tunnel: { enabled: true, name: ' ' } }), {}),
    /tunnel\.name/,
  );
});

test('loadConfig: non-positive tunnel.restartDelayMs falls back to 5000', () => {
  const zero = proxy.loadConfig(makeConfigFile({ ...VALID, tunnel: { restartDelayMs: 0 } }), {});
  assert.equal(zero.tunnel.restartDelayMs, 5000);
  const neg = proxy.loadConfig(makeConfigFile({ ...VALID, tunnel: { restartDelayMs: -1 } }), {});
  assert.equal(neg.tunnel.restartDelayMs, 5000);
});

test('loadConfig: empty tunnel.binary falls back to cloudflared', () => {
  const cfg = proxy.loadConfig(makeConfigFile({ ...VALID, tunnel: { binary: '' } }), {});
  assert.equal(cfg.tunnel.binary, 'cloudflared');
});

test('loadConfig: empty auth.header means unset, falls back to authorization', () => {
  const cfg = proxy.loadConfig(makeConfigFile({ ...VALID, auth: { header: '' } }), {});
  assert.equal(cfg.auth.header, 'authorization');
});

test('loadConfig: auth.header equal to session.header throws', () => {
  assert.throws(
    () => proxy.loadConfig(makeConfigFile({
      ...VALID,
      auth: { enabled: true, header: 'x-opencode-session' },
    }), { COP_AUTH_TOKEN: 'tok' }),
    /must differ/,
  );
});

test('loadConfig: session.header cannot equal auth.header even with auth disabled', () => {
  assert.throws(
    () => proxy.loadConfig(makeConfigFile({
      ...VALID,
      session: { ...VALID.session, header: 'authorization' },
    }), {}),
    /must differ/,
  );
});

test('loadConfig: auth.header and session.header differing only by case still conflict', () => {
  assert.throws(
    () => proxy.loadConfig(makeConfigFile({
      ...VALID,
      session: { ...VALID.session, header: 'authorization' },
      auth: { enabled: true, header: 'Authorization' },
    }), { COP_AUTH_TOKEN: 'tok' }),
    /must differ/,
  );
});

// ---------- Task 2: auth pure functions ----------

test('checkAuth: passes when enabled=false or config missing', () => {
  assert.equal(proxy.checkAuth({ enabled: false }, {}), true);
  assert.equal(proxy.checkAuth(undefined, {}), true);
  assert.equal(proxy.checkAuth({ enabled: false, header: 'authorization', token: 'x' }, {}), true);
});

test('checkAuth: rejects missing/empty/no Bearer prefix/wrong token', () => {
  const cfg = { enabled: true, header: 'authorization', token: 'secret' };
  assert.equal(proxy.checkAuth(cfg, {}), false);
  assert.equal(proxy.checkAuth(cfg, { authorization: '' }), false);
  assert.equal(proxy.checkAuth(cfg, { authorization: 'secret' }), false);   // missing Bearer prefix
  assert.equal(proxy.checkAuth(cfg, { authorization: 'Bearer ' }), false);  // empty after prefix
  assert.equal(proxy.checkAuth(cfg, { authorization: 'Bearer wrong' }), false);
});

test('checkAuth: correct token passes, Bearer prefix case-insensitive', () => {
  const cfg = { enabled: true, header: 'authorization', token: 'secret' };
  assert.equal(proxy.checkAuth(cfg, { authorization: 'Bearer secret' }), true);
  assert.equal(proxy.checkAuth(cfg, { authorization: 'bearer secret' }), true);
  assert.equal(proxy.checkAuth(cfg, { authorization: 'BEARER secret' }), true);
});

test('checkAuth: custom header name works, other headers ignored', () => {
  const cfg = { enabled: true, header: 'x-api-token', token: 'secret' };
  assert.equal(proxy.checkAuth(cfg, { 'x-api-token': 'Bearer secret' }), true);
  assert.equal(proxy.checkAuth(cfg, { authorization: 'Bearer secret' }), false);
});

test('checkAuth: tokens of different lengths rejected without throwing (sha256 normalization path)', () => {
  const cfg = { enabled: true, header: 'authorization', token: 'secret' };
  assert.equal(proxy.checkAuth(cfg, { authorization: 'Bearer a-much-longer-token-value' }), false);
  assert.equal(proxy.checkAuth(cfg, { authorization: 'Bearer x' }), false);
});

test('checkAuth: short-circuits rejection for non-string/missing token (prevents String(undefined) bypass)', () => {
  assert.equal(proxy.checkAuth({ enabled: true, header: 'authorization' }, { authorization: 'Bearer undefined' }), false);
  assert.equal(proxy.checkAuth({ enabled: true, header: 'authorization', token: 123 }, { authorization: 'Bearer 123' }), false);
  assert.equal(proxy.checkAuth({ enabled: true, header: 'authorization', token: '' }, { authorization: 'Bearer ' }), false);
});

test('loadConfig: blank PROXY_AUTH_TOKEN throws when auth is enabled', () => {
  assert.throws(
    () => proxy.loadConfig(makeConfigFile({ ...VALID, auth: { enabled: true } }), { COP_AUTH_TOKEN: '   ' }),
    /PROXY_AUTH_TOKEN/,
  );
});

test('checkAuth: falls back to authorization when no header is configured', () => {
  assert.equal(proxy.checkAuth({ enabled: true, token: 'secret' }, { authorization: 'Bearer secret' }), true);
});

test('checkAuth: trims surrounding whitespace on the header value', () => {
  const cfg = { enabled: true, header: 'authorization', token: 'secret' };
  assert.equal(proxy.checkAuth(cfg, { authorization: '  Bearer secret ' }), true);
  assert.equal(proxy.checkAuth(cfg, { authorization: 'Bearer   secret' }), true);
});

// ---------- Task 3: auth end-to-end ----------

test('auth passes: request relayed, access token replaced with upstream apiKey', async (t) => {
  let seenAuth = null;
  const up = await startFakeUpstream((rq, rs) => { seenAuth = rq.headers.authorization; rs.end('{"ok":true}'); });
  const p = await startProxy({
    baseUrl: `http://127.0.0.1:${up.port}`, apiKey: 'up-key', session: VALID.session,
    log: { headers: false, body: false }, auth: { enabled: true, header: 'authorization', token: 'access-token' },
  });
  t.after(() => closeSrv(p.srv));
  t.after(() => closeSrv(up.srv));
  const res = await req(p.port, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: 'Bearer access-token' } }, '{}');
  assert.equal(res.status, 200);
  assert.equal(seenAuth, 'Bearer up-key'); // token isolation: replaced with the real upstream key
});

test('auth fails: 401 and upstream receives 0 requests', async (t) => {
  let upstreamHits = 0;
  const up = await startFakeUpstream((rq, rs) => { upstreamHits++; rs.end('ok'); });
  const p = await startProxy({
    baseUrl: `http://127.0.0.1:${up.port}`, apiKey: 'k', session: VALID.session,
    log: { headers: false, body: false }, auth: { enabled: true, header: 'authorization', token: 'secret' },
  });
  t.after(() => closeSrv(p.srv));
  t.after(() => closeSrv(up.srv));
  const res = await req(p.port, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: 'Bearer wrong' } }, '{}');
  assert.equal(res.status, 401);
  const parsed = JSON.parse(res.body);
  assert.equal(parsed.error.code, 401);
  assert.ok(String(res.headers['content-type']).includes('application/json'));
  assert.equal(parsed.error.type, 'proxy_error');
  assert.ok(parsed.error.message);
  assert.equal(upstreamHits, 0);
});

test('auth fails: no Authorization header also returns 401', async (t) => {
  const up = await startFakeUpstream((rq, rs) => rs.end('ok'));
  const p = await startProxy({
    baseUrl: `http://127.0.0.1:${up.port}`, apiKey: 'k', session: VALID.session,
    log: { headers: false, body: false }, auth: { enabled: true, header: 'authorization', token: 'secret' },
  });
  t.after(() => closeSrv(p.srv));
  t.after(() => closeSrv(up.srv));
  const res = await req(p.port, { method: 'POST', path: '/v1/chat/completions', headers: {} }, '{}');
  assert.equal(res.status, 401);
});

test('auth disabled: no token still relays (backward compatible)', async (t) => {
  const up = await startFakeUpstream((rq, rs) => rs.end('ok'));
  const p = await startProxy({ baseUrl: `http://127.0.0.1:${up.port}`, apiKey: 'k', session: VALID.session, log: { headers: false, body: false } });
  t.after(() => closeSrv(p.srv));
  t.after(() => closeSrv(up.srv));
  const res = await req(p.port, { method: 'POST', path: '/v1/chat/completions', headers: {} }, '{}');
  assert.equal(res.status, 200);
  assert.equal(res.body, 'ok');
});

test('auth failure: received token is never echoed', async (t) => {
  const logs = [];
  const origWarn = console.warn;
  console.warn = (...a) => logs.push(a.join(' '));
  try {
    const up = await startFakeUpstream((rq, rs) => rs.end('ok'));
    const p = await startProxy({
      baseUrl: `http://127.0.0.1:${up.port}`, apiKey: 'k', session: VALID.session,
      log: { headers: false, body: false }, auth: { enabled: true, header: 'authorization', token: 'secret' },
    });
    t.after(() => closeSrv(p.srv));
    t.after(() => closeSrv(up.srv));
    await req(p.port, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: 'Bearer super-secret-guess' } }, '{}');
  } finally {
    console.warn = origWarn;
  }
  const all = logs.join('\n');
  assert.ok(all.includes('401'));
  assert.ok(!all.includes('super-secret-guess'));
});

// ---------- mandatory review round: token isolation and auth short-circuit regressions ----------

test('auth failure returns 401 before body buffering (responds without reading the whole body)', { timeout: 5000 }, async (t) => {
  const dead = await getDeadPort();
  const p = await startProxy({
    baseUrl: `http://127.0.0.1:${dead}`, apiKey: 'k', session: VALID.session,
    log: { headers: false, body: false }, auth: { enabled: true, header: 'authorization', token: 'secret' },
  });
  t.after(() => closeSrv(p.srv));
  await new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: p.port, method: 'POST', path: '/v1/chat/completions',
      headers: { authorization: 'Bearer wrong', 'content-length': '1000000' } }, (res) => {
      try { assert.equal(res.statusCode, 401); } catch (e) { reject(e); return; }
      res.resume();
      res.on('end', () => { r.destroy(); resolve(); });
    });
    r.on('error', () => resolve());
    r.write('x'.repeat(1000)); // write 1KB only, far below content-length=1000000
    // deliberately never call r.end(): if the server waited for the full body, this test would time out
  });
});

test('custom auth header: access token not leaked upstream (token and upstream key isolated)', async (t) => {
  let seen = null;
  const up = await startFakeUpstream((rq, rs) => { seen = { x: rq.headers['x-api-token'], a: rq.headers.authorization }; rs.end('ok'); });
  const p = await startProxy({
    baseUrl: `http://127.0.0.1:${up.port}`, apiKey: 'up-key', session: VALID.session,
    log: { headers: false, body: false }, auth: { enabled: true, header: 'x-api-token', token: 'access-token' },
  });
  t.after(() => closeSrv(p.srv));
  t.after(() => closeSrv(up.srv));
  const res = await req(p.port, { method: 'POST', path: '/v1/chat/completions', headers: { 'x-api-token': 'Bearer access-token' } }, '{}');
  assert.equal(res.status, 200);
  assert.equal(seen.a, 'Bearer up-key');
  assert.equal(seen.x, undefined); // access token must not be forwarded upstream
});

test('custom auth header: logs do not leak the access token', async (t) => {
  const logs = [];
  const orig = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  try {
    const up = await startFakeUpstream((rq, rs) => rs.end('ok'));
    const p = await startProxy({
      baseUrl: `http://127.0.0.1:${up.port}`, apiKey: 'k', session: VALID.session,
      log: { headers: true, body: false }, auth: { enabled: true, header: 'x-api-token', token: 'access-token' },
    });
    t.after(() => closeSrv(p.srv));
    t.after(() => closeSrv(up.srv));
    await req(p.port, { method: 'POST', path: '/v1/chat/completions', headers: { 'x-api-token': 'Bearer access-token' } }, '{}');
  } finally {
    console.log = orig;
  }
  assert.ok(!logs.join('\n').includes('access-token'));
});

// ---------- derive Cursor's public Base URL from cloudflared config.yml ----------

test('parseTunnelHostnames: parses ingress hostname/service, catch-all ignored', () => {
  const entries = proxy.parseTunnelHostnames([
    'tunnel: b0477f95-b418-431d-91df-cd8c863629fa',
    'credentials-file: C:\\Users\\u\\.cloudflared\\b0477f95.json',
    '',
    'ingress:',
    '  - hostname: proxy.example.com',
    '    service: http://127.0.0.1:8787',
    '  - service: http_status:404',
  ].join('\n'));
  assert.deepEqual(entries, [{ hostname: 'proxy.example.com', service: 'http://127.0.0.1:8787' }]);
});

test('parseTunnelHostnames: quotes and inline comments are stripped', () => {
  const entries = proxy.parseTunnelHostnames([
    'ingress:',
    "  - hostname: 'proxy.example.com'   # main entry",
    '    service: http://127.0.0.1:8787 # local proxy',
    '  - hostname: "alt.example.com"',
    '    service: http://127.0.0.1:9999',
  ].join('\n'));
  assert.deepEqual(entries, [
    { hostname: 'proxy.example.com', service: 'http://127.0.0.1:8787' },
    { hostname: 'alt.example.com', service: 'http://127.0.0.1:9999' },
  ]);
});

test('parseTunnelHostnames: stops ingesting after ingress block returns to top level (indentation check)', () => {
  const entries = proxy.parseTunnelHostnames([
    'ingress:',
    '  - hostname: proxy.example.com',
    '    service: http://127.0.0.1:8787',
    'warp-routing:',
    '  enabled: true',
    'originRequest:',
    '  connectTimeout: 30',
  ].join('\n'));
  assert.deepEqual(entries, [{ hostname: 'proxy.example.com', service: 'http://127.0.0.1:8787' }]);
});

test('parseTunnelHostnames: comment and blank lines are skipped', () => {
  const entries = proxy.parseTunnelHostnames([
    '# note',
    'ingress:',
    '',
    '  # entry',
    '  - hostname: proxy.example.com',
    '    service: http://127.0.0.1:8787',
  ].join('\n'));
  assert.deepEqual(entries, [{ hostname: 'proxy.example.com', service: 'http://127.0.0.1:8787' }]);
});

test('parseTunnelHostnames: no ingress / no hostname returns an empty array', () => {
  assert.deepEqual(proxy.parseTunnelHostnames('tunnel: x\n'), []);
  assert.deepEqual(proxy.parseTunnelHostnames('ingress:\n  - service: http_status:404\n'), []);
  assert.deepEqual(proxy.parseTunnelHostnames(''), []);
});

test('pickPublicHost: prefers the entry whose service port matches this proxy', () => {
  const entries = [
    { hostname: 'other.example.com', service: 'http://127.0.0.1:9999' },
    { hostname: 'proxy.example.com', service: 'http://127.0.0.1:8787' },
  ];
  assert.equal(proxy.pickPublicHost(entries, 8787), 'proxy.example.com');
});

test('pickPublicHost: falls back to the first hostname; empty list returns null', () => {
  const entries = [
    { hostname: 'first.example.com', service: 'http://127.0.0.1:9999' },
    { hostname: 'second.example.com', service: 'http://127.0.0.1:8888' },
  ];
  assert.equal(proxy.pickPublicHost(entries, 8787), 'first.example.com');
  assert.equal(proxy.pickPublicHost([], 8787), null);
});

test('derivePublicBaseUrl: derives https://host/v1 from config.yml', () => {
  const r = proxy.derivePublicBaseUrl({ configFile: 'C:/cf/config.yml' }, 8787,
    () => 'ingress:\n  - hostname: proxy.example.com\n    service: http://127.0.0.1:8787\n  - service: http_status:404\n');
  assert.equal(r.url, 'https://proxy.example.com/v1');
  assert.equal(r.hostname, 'proxy.example.com');
  assert.equal(r.error, null);
});

test('derivePublicBaseUrl: no configFile returns error rather than throwing', () => {
  const r = proxy.derivePublicBaseUrl({ configFile: '  ' }, 8787, () => { throw new Error('should not read'); });
  assert.equal(r.url, null);
  assert.ok(r.error);
});

test('derivePublicBaseUrl: read failure returns error rather than throwing (startup uninterrupted)', () => {
  const r = proxy.derivePublicBaseUrl({ configFile: 'C:/nope.yml' }, 8787,
    () => { const e = new Error('ENOENT: no such file'); e.code = 'ENOENT'; throw e; });
  assert.equal(r.url, null);
  assert.ok(r.error.includes('ENOENT'));
});

test('derivePublicBaseUrl: no hostname in config.yml returns error', () => {
  const r = proxy.derivePublicBaseUrl({ configFile: 'C:/cf/config.yml' }, 8787,
    () => 'ingress:\n  - service: http_status:404\n');
  assert.equal(r.url, null);
  assert.ok(r.error);
});

test('formatCursorSetup: prints public Base URL and a redacted token hint', () => {
  const lines = proxy.formatCursorSetup(
    { auth: { enabled: true, header: 'authorization', token: 'cop-abc123' }, tunnel: { configFile: 'C:/cf/config.yml' } },
    { url: 'https://proxy.example.com/v1', hostname: 'proxy.example.com', error: null },
  );
  assert.equal(lines.length, 2);
  assert.ok(lines[0].includes('https://proxy.example.com/v1'));
  assert.ok(lines[0].includes('proxy.example.com'));
  assert.ok(lines[1].includes('PROXY_AUTH_TOKEN'));
  assert.ok(!lines.join('\n').includes('cop-abc123')); // no secret value ever printed
});

test('formatCursorSetup: prints only the access token hint, never the upstream apiKey', () => {
  const lines = proxy.formatCursorSetup(
    { apiKey: 'sk-UPSTREAM-SECRET', auth: { enabled: true, header: 'authorization', token: 'cop-abc123' }, tunnel: { configFile: 'C:/cf/config.yml' } },
    { url: 'https://proxy.example.com/v1', hostname: 'proxy.example.com', error: null },
  );
  assert.ok(!lines.join('\n').includes('sk-UPSTREAM-SECRET'));
});

test('formatCursorSetup: auth disabled prints "any value" hint, not an empty token', () => {
  const lines = proxy.formatCursorSetup(
    { auth: { enabled: false, header: 'authorization', token: '' }, tunnel: { configFile: 'C:/cf/config.yml' } },
    { url: 'https://proxy.example.com/v1', hostname: 'proxy.example.com', error: null },
  );
  assert.equal(lines.length, 2);
  assert.ok(lines[1].includes('auth disabled'));
  assert.ok(/any/i.test(lines[1]));
});

test('formatCursorSetup: address failure still prints redacted token hint', () => {
  const lines = proxy.formatCursorSetup(
    { auth: { enabled: true, header: 'authorization', token: 'cop-abc123' }, tunnel: { configFile: 'C:/nope.yml' } },
    { url: null, hostname: null, error: 'cannot read C:/nope.yml: ENOENT' },
  );
  assert.equal(lines.length, 2);
  assert.ok(lines[0].includes('unknown'));
  assert.ok(lines[0].includes('ENOENT'));
  assert.ok(lines[0].includes('README'));
  assert.ok(lines[1].includes('PROXY_AUTH_TOKEN'));
  assert.ok(!lines.join('\n').includes('cop-abc123'));
});

// ---------- Task 4: tunnel argument assembly ----------

test('buildTunnelArgs: includes --config when configFile is set', () => {
  assert.deepEqual(
    proxy.buildTunnelArgs({ binary: 'cloudflared', name: 'cursor-proxy', configFile: 'C:/cf/config.yml', restartDelayMs: 5000 }),
    ['tunnel', '--config', 'C:/cf/config.yml', 'run', 'cursor-proxy'],
  );
});

test('buildTunnelArgs: no --config when configFile is unset', () => {
  assert.deepEqual(
    proxy.buildTunnelArgs({ binary: 'cloudflared', name: 'cursor-proxy', configFile: '', restartDelayMs: 5000 }),
    ['tunnel', 'run', 'cursor-proxy'],
  );
});

test('buildTunnelArgs: whitespace-only configFile is treated as unset', () => {
  assert.deepEqual(
    proxy.buildTunnelArgs({ binary: 'cloudflared', name: 't', configFile: '   ', restartDelayMs: 5000 }),
    ['tunnel', 'run', 't'],
  );
});

// ---------- reasoning_content replay (A) and fallback (B) ----------
// Background: in DeepSeek thinking mode with tools, historical assistant messages must send
// reasoning_content back or the upstream answers 400. Cursor does not preserve that field, so the proxy
// either fills it back (A) or falls back (B).

const RCFG = { replay: true, fallbackDisabled: true, cacheTtlMs: 7200000, maxEntries: 100 };

test('defaults: A (replay) off, B (fallbackDisabled) on', () => {
  const cfg = proxy.loadConfig(makeConfigFile({ baseUrl: 'https://api.example.com/v4', apiKey: 'k' }), {});
  assert.equal(cfg.reasoning.replay, false);          // A has a side effect (upstream concatenates filled reasoning into context, client jumps back), so off
  assert.equal(cfg.reasoning.fallbackDisabled, true); // B is a 400 rescue only, never rewrites history, so on
  // The fallback for cfg built directly (without loadConfig) must match
  const hot = proxy.createHotReloader({ session: { strategy: 'auto', header: 'h', staticId: 's', ttlMs: 1000 } });
  assert.equal(hot.config.reasoning.replay, false);
  assert.equal(hot.config.reasoning.fallbackDisabled, true);
});

test('proxyRequest (A off): no replay even when upstream returns reasoning_content (plain relay)', async (t) => {
  const rcSeen = [];
  const up = await startFakeUpstream((rq, rs) => {
    let b = '';
    rq.on('data', (c) => (b += c));
    rq.on('end', () => {
      const j = JSON.parse(b);
      rcSeen.push((j.messages || []).filter((m) => m.role === 'assistant').map((m) => m.reasoning_content || null));
      rs.writeHead(200, { 'content-type': 'application/json' });
      rs.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'done', reasoning_content: 'SHOULD-NOT-BE-REPLAYED', tool_calls: [{ type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } }] } }] }));
    });
  });
  const px = await startProxy({
    baseUrl: `http://127.0.0.1:${up.port}`, apiKey: 'k', session: VALID.session, log: { headers: false, body: false },
    reasoning: { ...RCFG, replay: false }, // only A off
  });
  t.after(() => closeSrv(px.srv));
  t.after(() => closeSrv(up.srv));
  await req(px.port, { method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' } },
    JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'go' }], tools: [{ type: 'function', function: { name: 'read_file' } }] }));
  await req(px.port, { method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' } },
    JSON.stringify({ model: 'm', messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: 'done', tool_calls: [{ type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } }] },
      { role: 'tool', tool_call_id: 't1', content: 'file body' },
    ], tools: [{ type: 'function', function: { name: 'read_file' } }] }));
  assert.deepEqual(rcSeen[1], [null]); // the upstream still sees no reasoning_content in round 2
});

test('messageFingerprint: ignores tool_call ids and whitespace, distinguishes content, empty message → null', () => {
  const a = { role: 'assistant', content: 'hi', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } }] };
  const b = { role: 'assistant', content: '  hi  ', tool_calls: [{ id: 'other-id', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } }] };
  const c = { role: 'assistant', content: 'different', tool_calls: [] };
  assert.equal(proxy.messageFingerprint(a), proxy.messageFingerprint(b)); // id/whitespace irrelevant
  assert.notEqual(proxy.messageFingerprint(a), proxy.messageFingerprint(c));
  assert.equal(proxy.messageFingerprint({ role: 'assistant', content: '' }), null); // empty message cannot be correlated
  assert.equal(proxy.messageFingerprint({ role: 'user', content: 'x' }), null);
});

test('extractAssistantFromSse: accumulates reasoning_content and reassembles fragmented tool_calls', () => {
  const sse = [
    'data: {"choices":[{"delta":{"reasoning_content":"think "}}]}',
    'data: {"choices":[{"delta":{"reasoning_content":"more"}}]}',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"read_","arguments":"{\\"pa"}}]}}]}',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"file","arguments":"th\\":\\"a\\"}"}}]}}]}',
    'data: [DONE]',
    '',
  ].join('\n');
  const msg = proxy.extractAssistantFromSse(sse);
  assert.equal(msg.reasoning_content, 'think more');
  assert.deepEqual(msg.tool_calls, [{ type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } }]);
  assert.equal(proxy.extractAssistantFromSse('data: [DONE]\n'), null);
});

test('extractAssistantFromJson: takes choices[0].message; non-JSON returns null', () => {
  const msg = proxy.extractAssistantFromJson('{"choices":[{"message":{"role":"assistant","content":"x","reasoning_content":"rc"}}]}');
  assert.equal(msg.reasoning_content, 'rc');
  assert.equal(proxy.extractAssistantFromJson('not json'), null);
});

test('replayReasoning: fills cached items; no tools or non-JSON returns unchanged', () => {
  const cache = proxy.createReasoningCache();
  const upstreamMsg = { role: 'assistant', content: 'done', reasoning_content: 'RC-TEXT', tool_calls: [{ type: 'function', function: { name: 'grep', arguments: '{"p":"x"}' } }] };
  assert.equal(proxy.rememberReasoning(cache, upstreamMsg, RCFG), true);

  const clientMsg = { role: 'assistant', content: 'done', tool_calls: [{ type: 'function', function: { name: 'grep', arguments: '{"p":"x"}' } }] }; // no rc, simulates Cursor
  const reqWithTools = Buffer.from(JSON.stringify({ messages: [clientMsg], tools: [{ type: 'function', function: { name: 'grep' } }] }));
  const r = proxy.replayReasoning(reqWithTools, cache, RCFG);
  assert.equal(r.filled, 1);
  assert.equal(JSON.parse(r.body.toString('utf8')).messages[0].reasoning_content, 'RC-TEXT');

  const noTools = proxy.replayReasoning(Buffer.from(JSON.stringify({ messages: [clientMsg] })), cache, RCFG);
  assert.equal(noTools.filled, 0);
  assert.equal(noTools.body.toString('utf8'), JSON.stringify({ messages: [clientMsg] })); // unchanged

  const notJson = Buffer.from('not json');
  assert.equal(proxy.replayReasoning(notJson, cache, RCFG).body, notJson); // plain relay
});

test('replayReasoning: cache miss counted in missing (for warning observability)', () => {
  const cache = proxy.createReasoningCache();
  const body = Buffer.from(JSON.stringify({ messages: [{ role: 'assistant', content: 'x', tool_calls: [{ type: 'function', function: { name: 'f', arguments: '{}' } }] }], tools: [{ type: 'function', function: { name: 'f' } }] }));
  const r = proxy.replayReasoning(body, cache, RCFG);
  assert.equal(r.filled, 0);
  assert.equal(r.missing, 1);
});

test('recallReasoning: no hit after cacheTtlMs', () => {
  const cache = proxy.createReasoningCache();
  const msg = { role: 'assistant', content: 'c', reasoning_content: 'rc' };
  proxy.rememberReasoning(cache, msg, RCFG);
  const fp = proxy.messageFingerprint(msg);
  assert.equal(proxy.recallReasoning(cache, fp, RCFG), 'rc');
  cache.entries.get(fp).createdAt -= RCFG.cacheTtlMs + 1; // make it expire
  assert.equal(proxy.recallReasoning(cache, fp, RCFG), null);
});

test('rememberReasoning: evicts the oldest when over maxEntries', () => {
  const cache = proxy.createReasoningCache();
  const small = { ...RCFG, maxEntries: 2 };
  for (const n of ['a', 'b', 'c']) proxy.rememberReasoning(cache, { role: 'assistant', content: n, reasoning_content: 'rc-' + n }, small);
  assert.equal(cache.entries.size, 2);
  assert.equal(proxy.recallReasoning(cache, proxy.messageFingerprint({ role: 'assistant', content: 'a' }), small), null); // oldest evicted
});

test('injectThinkingDisabled / looksLikeReasoningError', () => {
  const out = proxy.injectThinkingDisabled(Buffer.from(JSON.stringify({ messages: [], tools: [] })));
  assert.deepEqual(JSON.parse(out.toString('utf8')).thinking, { type: 'disabled' });
  assert.equal(proxy.injectThinkingDisabled(Buffer.from('not json')), null); // unparsable → null
  assert.equal(proxy.looksLikeReasoningError('The reasoning_content in the thinking mode must be passed back'), true);
  assert.equal(proxy.looksLikeReasoningError('{"ok":true}'), false);
  assert.equal(proxy.looksLikeReasoningError(undefined), false);
});

test('proxyRequest (B): upstream 400 mentioning reasoning_content retries once with thinking=disabled', async (t) => {
  const attempts = [];
  const up = await startFakeUpstream((rq, rs) => {
    let b = '';
    rq.on('data', (c) => (b += c));
    rq.on('end', () => {
      const j = JSON.parse(b);
      const disabled = !!(j.thinking && j.thinking.type === 'disabled');
      attempts.push({ disabled, toolsKept: Array.isArray(j.tools) && j.tools.length > 0, model: j.model });
      rs.writeHead(disabled ? 200 : 400, { 'content-type': 'application/json' });
      rs.end(disabled ? '{"ok":true}' : JSON.stringify({ error: { message: 'The `reasoning_content` in the thinking mode must be passed back to the API.' } }));
    });
  });
  const px = await startProxy({ baseUrl: `http://127.0.0.1:${up.port}`, apiKey: 'k', session: VALID.session, log: { headers: false, body: false }, reasoning: RCFG });
  t.after(() => closeSrv(px.srv));
  t.after(() => closeSrv(up.srv));
  const res = await req(px.port, { method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' } },
    JSON.stringify({ model: 'deepseek-v4-flash', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'x' } }] }));
  assert.equal(res.status, 200);        // client never sees the 400
  assert.equal(res.body, '{"ok":true}');
  assert.equal(attempts.length, 2);     // first + retry
  assert.equal(attempts[0].disabled, false);
  assert.equal(attempts[1].disabled, true);
  assert.equal(attempts[1].toolsKept, true); // retry keeps tools
  assert.equal(attempts[1].model, 'deepseek-v4-flash'); // other fields unchanged
});

test('proxyRequest (B): unrelated 400 relayed as-is, no retry', async (t) => {
  let hits = 0;
  const up = await startFakeUpstream((rq, rs) => {
    hits += 1;
    rq.resume();
    rs.writeHead(400, { 'content-type': 'application/json' });
    rs.end('{"error":{"message":"some unrelated bad request"}}');
  });
  const px = await startProxy({ baseUrl: `http://127.0.0.1:${up.port}`, apiKey: 'k', session: VALID.session, log: { headers: false, body: false }, reasoning: RCFG });
  t.after(() => closeSrv(px.srv));
  t.after(() => closeSrv(up.srv));
  const res = await req(px.port, { method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' } }, '{"model":"m","messages":[]}');
  assert.equal(res.status, 400);
  assert.equal(res.body, '{"error":{"message":"some unrelated bad request"}}'); // as-is
  assert.equal(hits, 1); // no retry
});

test('proxyRequest (A): caches upstream reasoning_content and fills it back on the next request', async (t) => {
  const rcText = 'Let me read the file first.';
  const rcSeen = [];
  const up = await startFakeUpstream((rq, rs) => {
    let b = '';
    rq.on('data', (c) => (b += c));
    rq.on('end', () => {
      const j = JSON.parse(b);
      rcSeen.push((j.messages || []).filter((m) => m.role === 'assistant').map((m) => m.reasoning_content || null));
      rs.writeHead(200, { 'content-type': 'application/json' });
      if (rcSeen.length === 1) {
        rs.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'done', reasoning_content: rcText, tool_calls: [{ type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } }] } }] }));
      } else {
        rs.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
      }
    });
  });
  const px = await startProxy({ baseUrl: `http://127.0.0.1:${up.port}`, apiKey: 'k', session: VALID.session, log: { headers: false, body: false }, reasoning: RCFG });
  t.after(() => closeSrv(px.srv));
  t.after(() => closeSrv(up.srv));
  // Round 1: build the cache
  const r1 = await req(px.port, { method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' } },
    JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'go' }], tools: [{ type: 'function', function: { name: 'read_file' } }] }));
  assert.equal(r1.status, 200);
  // Round 2: include the previous assistant message without reasoning_content (simulates Cursor)
  const r2 = await req(px.port, { method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' } },
    JSON.stringify({ model: 'm', messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: 'done', tool_calls: [{ type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } }] },
      { role: 'tool', tool_call_id: 't1', content: 'file body' },
    ], tools: [{ type: 'function', function: { name: 'read_file' } }] }));
  assert.equal(r2.status, 200);
  assert.deepEqual(rcSeen[1], [rcText]); // the proxy filled reasoning_content back in
});

test('proxyRequest: upstream 4xx error body written to log (401 diagnosable), response still relayed as-is', async (t) => {
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(' '));
  try {
    const up = await startFakeUpstream((rq, rs) => {
      rq.resume();
      rs.writeHead(401, { 'content-type': 'application/json' });
      rs.end('{"error":{"message":"invalid api key or subscription expired"}}');
    });
    const px = await startProxy({ baseUrl: `http://127.0.0.1:${up.port}`, apiKey: 'k', session: VALID.session, log: { headers: false, body: false }, reasoning: RCFG });
    t.after(() => closeSrv(px.srv));
    t.after(() => closeSrv(up.srv));
    const res = await req(px.port, { method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' } }, '{}');
    assert.equal(res.status, 401);
    assert.equal(res.body, '{"error":{"message":"invalid api key or subscription expired"}}'); // client still gets the full error body
  } finally {
    console.warn = origWarn;
  }
  const all = warns.join('\n');
  assert.ok(all.includes('[upstream] 401 body:'), 'should log the upstream error body for diagnosis');
  assert.ok(all.includes('subscription expired'));
});

test('proxyRequest: log.upstreamErrors=false does not print the error body (still relayed as-is)', async (t) => {
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(' '));
  try {
    const up = await startFakeUpstream((rq, rs) => {
      rq.resume();
      rs.writeHead(500, { 'content-type': 'application/json' });
      rs.end('{"error":{"message":"boom-secret"}}');
    });
    const px = await startProxy({ baseUrl: `http://127.0.0.1:${up.port}`, apiKey: 'k', session: VALID.session, log: { headers: false, body: false, upstreamErrors: false }, reasoning: RCFG });
    t.after(() => closeSrv(px.srv));
    t.after(() => closeSrv(up.srv));
    const res = await req(px.port, { method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' } }, '{}');
    assert.equal(res.status, 500);
    assert.equal(res.body, '{"error":{"message":"boom-secret"}}');
  } finally {
    console.warn = origWarn;
  }
  assert.ok(!warns.join('\n').includes('boom-secret'));
});

// ---------- Task 5: tunnel manager ----------

const { EventEmitter } = require('node:events');

function makeFakeSpawn() {
  const children = [];
  const calls = [];
  const spawn = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    const c = new EventEmitter();
    c.kill = () => { c.killed = true; };
    children.push(c);
    return c;
  };
  return { spawn, calls, children };
}

test('startTunnel: spawns the child with buildTunnelArgs', () => {
  const fake = makeFakeSpawn();
  const cfg = {
    log: { tunnel: false },
    tunnel: { enabled: true, binary: 'cloudflared', name: 'cursor-proxy', configFile: '', restartDelayMs: 5000 },
  };
  const tun = proxy.startTunnel(cfg, { spawn: fake.spawn });
  try {
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0].bin, 'cloudflared');
    assert.deepEqual(fake.calls[0].args, ['tunnel', 'run', 'cursor-proxy']);
    assert.equal(fake.calls[0].opts.stdio, 'ignore'); // silent when log.tunnel=false
  } finally {
    tun.stop();
  }
});

test('startTunnel: log.tunnel=true relays child output (stdio=inherit)', () => {
  const fake = makeFakeSpawn();
  const cfg = {
    log: { tunnel: true },
    tunnel: { enabled: true, binary: 'cloudflared', name: 't', configFile: 'C:/cf/config.yml', restartDelayMs: 5000 },
  };
  const tun = proxy.startTunnel(cfg, { spawn: fake.spawn });
  try {
    assert.equal(fake.calls[0].opts.stdio, 'inherit');
    assert.deepEqual(fake.calls[0].args, ['tunnel', '--config', 'C:/cf/config.yml', 'run', 't']);
  } finally {
    tun.stop();
  }
});

test('startTunnel: restarts after abnormal exit per restartDelayMs', async (t) => {
  const fake = makeFakeSpawn();
  const cfg = {
    log: { tunnel: false },
    tunnel: { enabled: true, binary: 'cloudflared', name: 't', configFile: '', restartDelayMs: 20 },
  };
  const tun = proxy.startTunnel(cfg, { spawn: fake.spawn });
  t.after(() => tun.stop());
  assert.equal(fake.calls.length, 1);
  // A real child emits 'exit' + 'close'; ENOENT emits only 'error' + 'close'.
  // The manager listens on 'close' to cover both cases uniformly (verified by probe).
  fake.children[0].emit('close', 1, null);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(fake.calls.length, 2, 'should relaunch after abnormal exit');
});

test('startTunnel: stop() kills the child and never restarts', async (t) => {
  const fake = makeFakeSpawn();
  const cfg = {
    log: { tunnel: false },
    tunnel: { enabled: true, binary: 'cloudflared', name: 't', configFile: '', restartDelayMs: 20 },
  };
  const tun = proxy.startTunnel(cfg, { spawn: fake.spawn });
  tun.stop();
  assert.equal(fake.children[0].killed, true);
  fake.children[0].emit('close', 0, null);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(fake.calls.length, 1, 'should not relaunch after stop');
});

test('startTunnel: missing binary (ENOENT) does not restart forever; proxy keeps serving', async (t) => {
  const up = await startFakeUpstream((rq, rs) => rs.end('ok'));
  t.after(() => closeSrv(up.srv));
  const cfg = {
    baseUrl: `http://127.0.0.1:${up.port}`, apiKey: 'k', session: VALID.session,
    log: { headers: false, body: false, tunnel: false },
    tunnel: { enabled: true, binary: 'cop-nonexistent-binary-xyz', name: 't', configFile: '', restartDelayMs: 20 },
  };
  const errs = [];
  const origErr = console.error;
  console.error = (...a) => errs.push(a.join(' '));
  const tun = proxy.startTunnel(cfg, {});
  t.after(() => tun.stop());
  try {
    const p = await startProxy(cfg);
    t.after(() => closeSrv(p.srv));
    const res = await req(p.port, { method: 'POST', path: '/v1/chat/completions', headers: {} }, '{}');
    assert.equal(res.status, 200);   // a broken tunnel does not affect the proxy
    assert.equal(res.body, 'ok');
    await new Promise((r) => setTimeout(r, 120)); // wait for the spawn ENOENT to surface
    assert.ok(errs.join('\n').includes('cop-nonexistent-binary-xyz'), 'should report the missing binary');
  } finally {
    console.error = origErr;
  }
});

test('startTunnel: ENOENT spawns once only, no infinite restart (assert spawn count)', async (t) => {
  const fake = makeFakeSpawn();
  const cfg = {
    log: { tunnel: false },
    tunnel: { enabled: true, binary: 'cop-missing', name: 't', configFile: '', restartDelayMs: 20 },
  };
  const origErr = console.error;
  console.error = () => {}; // suppress the expected error output so it does not pollute the test log
  const tun = proxy.startTunnel(cfg, { spawn: fake.spawn });
  t.after(() => { tun.stop(); console.error = origErr; });
  const child = fake.children[0];
  // Simulate the real ENOENT event order: 'error' (code=ENOENT) followed by 'close'
  child.emit('error', Object.assign(new Error('spawn cop-missing ENOENT'), { code: 'ENOENT' }));
  child.emit('close', -2, null);
  await new Promise((r) => setTimeout(r, 200)); // well above restartDelayMs*2
  console.error = origErr;
  assert.equal(fake.calls.length, 1, 'ENOENT must not trigger relaunch');
  assert.equal(tun.state.restarts, 0, 'restarts must stay 0 on ENOENT');
});

test('startTunnel: fatal spawn error (EACCES) also does not restart forever', async (t) => {
  const fake = makeFakeSpawn();
  const errs = [];
  const origErr = console.error;
  console.error = (...a) => errs.push(a.join(' '));
  const cfg = {
    log: { tunnel: false },
    tunnel: { enabled: true, binary: 'cop-noexec', name: 't', configFile: '', restartDelayMs: 20 },
  };
  const tun = proxy.startTunnel(cfg, { spawn: fake.spawn });
  t.after(() => { tun.stop(); console.error = origErr; });
  fake.children[0].emit('error', Object.assign(new Error('spawn cop-noexec EACCES'), { code: 'EACCES' }));
  fake.children[0].emit('close', -2, null);
  await new Promise((r) => setTimeout(r, 200));
  console.error = origErr;
  assert.equal(fake.calls.length, 1, 'EACCES must not trigger relaunch');
});

test('health endpoint: GET /health returns 200 without upstream or auth', async (t) => {
  const srv = proxy.createServer(proxy.createHotReloader(proxy.loadConfig(makeConfigFile(VALID), {})));
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => srv.close(resolve)));
  const port = srv.address().port;
  for (const path of ['/health', '/healthz']) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok' });
  }
});

// ---------- Responses input normalization (structured tool output → input/<i>/output 400) ----------

test('normalizeOutputValue: strings are preserved as-is', () => {
  assert.equal(proxy.normalizeOutputValue('hello'), 'hello');
  assert.equal(proxy.normalizeOutputValue(''), '');
});

test('normalizeOutputValue: objects serialize to JSON text (no more upstream union validation error)', () => {
  assert.equal(proxy.normalizeOutputValue({ ok: true, n: 2 }), '{"ok":true,"n":2}');
  assert.equal(proxy.normalizeOutputValue([{ a: 1 }]), '{"a":1}');
});

test('normalizeOutputValue: null/undefined become empty text, numbers and booleans become strings', () => {
  assert.equal(proxy.normalizeOutputValue(null), '');
  assert.equal(proxy.normalizeOutputValue(undefined), '');
  assert.equal(proxy.normalizeOutputValue(42), '42');
  assert.equal(proxy.normalizeOutputValue(false), 'false');
});

test('normalizeOutputValue: pure-text parts collapse to a string, image parts are kept', () => {
  assert.equal(proxy.normalizeOutputValue([
    { type: 'input_text', text: 'a' },
    { type: 'text', text: 'b' },
    'c',
  ]), 'a\nb\nc');
  const withImage = proxy.normalizeOutputValue([
    { type: 'input_text', text: 'shot' },
    { type: 'input_image', image_url: 'data:image/png;base64,AAA' },
  ]);
  assert.ok(Array.isArray(withImage));
  assert.deepEqual(withImage[1], { type: 'input_image', image_url: 'data:image/png;base64,AAA' });
});

test('normalizeOutputValue: invalid parts downgrade to text without losing content', () => {
  // after pure-text normalization a single-element array collapses to a string
  assert.equal(proxy.normalizeOutputValue([{ type: 'weird', payload: { x: 1 } }]), '{"type":"weird","payload":{"x":1}}');
  // mixed with an image, the array stays and the invalid part is downgraded in place
  const mixed = proxy.normalizeOutputValue([{ type: 'weird' }, { type: 'input_image', image_url: 'data:x' }]);
  assert.deepEqual(mixed, [{ type: 'input_text', text: '{"type":"weird"}' }, { type: 'input_image', image_url: 'data:x' }]);
});

test('sanitizeResponsesInput: input[6].output object → string, with index reported', () => {
  const input = [];
  for (let i = 0; i < 6; i += 1) input.push({ type: 'message', role: i % 2 ? 'assistant' : 'user', content: [{ type: 'input_text', text: `m${i}` }] });
  input.push({ type: 'function_call_output', call_id: 'call_1', output: { structured: true } });
  const body = Buffer.from(JSON.stringify({ model: 'x', input }));
  const out = proxy.sanitizeResponsesInput(body);
  assert.equal(out.changes.length, 1);
  assert.equal(out.changes[0].index, 6);
  assert.equal(out.changes[0].field, 'output');
  const parsed = JSON.parse(out.body.toString('utf8'));
  assert.equal(parsed.input[6].output, '{"structured":true}');
  assert.equal(parsed.input[0].content[0].text, 'm0'); // other items untouched
});

test('sanitizeResponsesInput: valid and unparsable bodies returned unchanged (same Buffer)', () => {
  const valid = Buffer.from(JSON.stringify({ input: [{ type: 'message', role: 'user', content: 'hi' }, { type: 'function_call_output', call_id: 'c', output: 'ok' }] }));
  assert.equal(proxy.sanitizeResponsesInput(valid).body, valid);
  const notJson = Buffer.from('not json');
  assert.equal(proxy.sanitizeResponsesInput(notJson).body, notJson);
  const noInput = Buffer.from(JSON.stringify({ messages: [{ role: 'tool', output: { a: 1 } }] }));
  assert.equal(proxy.sanitizeResponsesInput(noInput).body, noInput);
});

test('describeInputItem: locates the request item from a schema error path, prints shape only', () => {
  const input = [];
  for (let i = 0; i < 6; i += 1) input.push({ type: 'message', role: 'user', content: 'm' });
  input.push({ type: 'function_call_output', call_id: 'call_1', output: { secret: 'do-not-log' } });
  const body = Buffer.from(JSON.stringify({ input }));
  const detail = proxy.describeInputItem(body, 'Validation failed: input/6/output: must be string; input/6/output: must be array');
  assert.match(detail, /input\[6\]/);
  assert.match(detail, /function_call_output/);
  assert.match(detail, /output=object\{secret\}/);
  assert.ok(!detail.includes('do-not-log'));
});

test('describeInputItem: non-schema errors or missing items return null / an explicit note', () => {
  assert.equal(proxy.describeInputItem(Buffer.from('{}'), 'upstream exploded'), null);
  const detail = proxy.describeInputItem(Buffer.from(JSON.stringify({ input: [] })), 'input/6/output: bad');
  assert.match(detail, /item absent/);
});

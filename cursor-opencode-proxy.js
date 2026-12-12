'use strict';
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const { randomUUID } = crypto;

// .env is the single source of truth for secrets. No value is ever logged.
// OPENCODE_API_KEY -> upstream key; PROXY_AUTH_TOKEN -> Cursor-facing access token.
function loadDotEnv(file) {
  let raw = null;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { /* env_file may inject values instead */ }
  if (raw) {
    for (const line of raw.split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (!m) continue;
      let value = m[2];
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (process.env[m[1]] === undefined) process.env[m[1]] = value;
    }
  }
  // Mapping also runs when secrets come from Docker env_file (no .env inside the image).
  const key = process.env.OPENCODE_API_KEY;
  if (!process.env.COP_API_KEY && key && !key.startsWith('REPLACE_WITH')) {
    process.env.COP_API_KEY = key;
  }
  // Also accept the Hermes-style variable when a key is injected into the environment.
  if (!process.env.COP_API_KEY && process.env.OPENCODE_GO_API_KEY) {
    process.env.COP_API_KEY = process.env.OPENCODE_GO_API_KEY;
  }
  const proxyToken = process.env.PROXY_AUTH_TOKEN;
  if (!process.env.COP_AUTH_TOKEN && proxyToken && !proxyToken.startsWith('REPLACE_WITH')) {
    process.env.COP_AUTH_TOKEN = proxyToken;
  }
}

const STRATEGIES = ['auto', 'per-request', 'static'];
const PROBE_HEADERS = ['x-session-id', 'x-client-session-id', 'x-request-id'];
// Device-level fallback header: it only participates when none of the session headers above appeared.
// Background: Cursor confirmed (forum.cursor.com topic 166994, CursorStaff reply) that requests sent to a
// custom OpenAI-compatible base URL carry no conversation/agent identity header, so the auto strategy used
// to mint a new UUID per request. cf-warp-tag-id is injected by Cloudflare and is stable across requests
// for one device (all conversations on a device share a session: a transitional compromise).
const DEVICE_PROBE_HEADERS = ['cf-warp-tag-id'];
const HOP_BY_HOP = ['host', 'connection', 'keep-alive', 'expect', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']; // expect: Node upstream requests do not send 100 Continue automatically; forwarding it would hang the upstream
const HEADER_TOKEN_RE = /^[-!#$%&'*+.^_`|~0-9A-Za-z]+$/; // RFC 7230 field-name token

function loadConfig(file, env = process.env) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new Error(`config: cannot read ${file}: ${e.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`config: invalid JSON in ${file}: ${e.message}`);
  }
  if (!parsed || typeof parsed !== 'object') throw new Error(`config: root of ${file} must be a JSON object`);
  const cfg = {
    port: 8787,
    baseUrl: '',
    apiKey: '',
    auth: { enabled: false, header: 'authorization', token: '' },
    tunnel: { enabled: false, binary: 'cloudflared', name: 'cursor-proxy', configFile: '', restartDelayMs: 5000 },
    session: { strategy: 'auto', header: 'x-opencode-session', staticId: '00000000-0000-4000-8000-000000000000', ttlMs: 7200000 },
    // A (replay) is off by default: filling reasoning_content back gets concatenated into the context by
    // the upstream, biasing the model toward earlier reasoning (Cursor shows this as "jumping back" in the
    // conversation). Only enable it explicitly when that side effect is acceptable.
    // B (fallbackDisabled) is on by default: only on an upstream 400 mentioning reasoning_content, retry
    // once with thinking disabled, injecting nothing into the history.
    reasoning: { replay: false, fallbackDisabled: true, cacheTtlMs: 7200000, maxEntries: 2000 },
    log: { headers: true, body: false, tunnel: false, upstreamErrors: true },
  };
  const missing = [];
  if (typeof parsed.baseUrl === 'string' && parsed.baseUrl) cfg.baseUrl = parsed.baseUrl.replace(/\/+$/, '');
  else missing.push('baseUrl');
  if (typeof parsed.apiKey === 'string' && parsed.apiKey) cfg.apiKey = parsed.apiKey;
  let missingApiKey = !cfg.apiKey;
  if (Number.isInteger(parsed.port) && parsed.port > 0 && parsed.port < 65536) cfg.port = parsed.port;
  if (typeof env.COP_PORT === 'string' && /^\d+$/.test(env.COP_PORT) && +env.COP_PORT > 0 && +env.COP_PORT < 65536) cfg.port = +env.COP_PORT;
  if (typeof env.COP_BASE_URL === 'string' && env.COP_BASE_URL) cfg.baseUrl = env.COP_BASE_URL.replace(/\/+$/, '');
  if (typeof env.COP_API_KEY === 'string' && env.COP_API_KEY) cfg.apiKey = env.COP_API_KEY;
  if (cfg.apiKey) missingApiKey = false;
  if (missing.length || missingApiKey) {
    const parts = missing.slice();
    if (missingApiKey) parts.push('apiKey');
    throw new Error(`config: missing: ${parts.join(', ')}`);
  }
  // Validate the final baseUrl value from both entry points (file/env): reject at startup when invalid or
  // when the protocol is not in the http(s) allowlist.
  let baseUrlValid = true;
  try {
    const u = new URL(cfg.baseUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') baseUrlValid = false;
  } catch { baseUrlValid = false; }
  if (!baseUrlValid) throw new Error(`config: invalid baseUrl: ${JSON.stringify(cfg.baseUrl)} (must be an absolute http/https URL)`);
  if (parsed.session && typeof parsed.session === 'object') {
    if (typeof parsed.session.header === 'string' && parsed.session.header) cfg.session.header = parsed.session.header;
    if (!HEADER_TOKEN_RE.test(cfg.session.header)) {
      throw new Error(`config: invalid session.header: ${JSON.stringify(cfg.session.header)} (must be an HTTP field-name token)`);
    }
    if (typeof parsed.session.staticId === 'string' && parsed.session.staticId) cfg.session.staticId = parsed.session.staticId;
    if (!cfg.session.staticId || !cfg.session.staticId.trim()) {
      throw new Error(`config: invalid session.staticId: ${JSON.stringify(cfg.session.staticId)} (must be non-empty)`);
    }
    if (Number.isInteger(parsed.session.ttlMs) && parsed.session.ttlMs > 0) cfg.session.ttlMs = parsed.session.ttlMs;
    if (STRATEGIES.includes(parsed.session.strategy)) cfg.session.strategy = parsed.session.strategy;
    else throw new Error(`config: invalid session.strategy: ${JSON.stringify(parsed.session.strategy)} (allowed: ${STRATEGIES.join(', ')})`);
  }
  if (parsed.auth && typeof parsed.auth === 'object') {
    if (typeof parsed.auth.enabled === 'boolean') cfg.auth.enabled = parsed.auth.enabled;
    if (typeof parsed.auth.header === 'string' && parsed.auth.header) cfg.auth.header = parsed.auth.header;
    if (!HEADER_TOKEN_RE.test(cfg.auth.header)) {
      throw new Error(`config: invalid auth.header: ${JSON.stringify(cfg.auth.header)} (must be an HTTP field-name token)`);
    }
    // Secrets are never read from config.json; PROXY_AUTH_TOKEN lives in .env.
  }
  if (typeof env.COP_AUTH_TOKEN === 'string' && env.COP_AUTH_TOKEN) cfg.auth.token = env.COP_AUTH_TOKEN;
  // auth enabled with an empty token = believed protected but actually fully open: reject at startup
  if (cfg.auth.enabled && !cfg.auth.token.trim()) {
    throw new Error('config: auth.enabled is true but no access token was found (set PROXY_AUTH_TOKEN in .env)');
  }
  // session.header must differ from auth.header: proxyRequest unconditionally writes
  // headers['authorization'] = upstream apiKey, and a later headers[session.header] = sessionId with the
  // same name would overwrite the upstream auth header and cause an upstream 401. Enforced with auth off too.
  if (cfg.session.header.toLowerCase() === cfg.auth.header.toLowerCase()) {
    throw new Error(`config: auth.header and session.header must differ, both are ${JSON.stringify(cfg.auth.header)}`);
  }
  if (parsed.tunnel && typeof parsed.tunnel === 'object') {
    if (typeof parsed.tunnel.enabled === 'boolean') cfg.tunnel.enabled = parsed.tunnel.enabled;
    if (typeof parsed.tunnel.binary === 'string' && parsed.tunnel.binary) cfg.tunnel.binary = parsed.tunnel.binary;
    if (typeof parsed.tunnel.name === 'string') cfg.tunnel.name = parsed.tunnel.name;
    if (typeof parsed.tunnel.configFile === 'string') cfg.tunnel.configFile = parsed.tunnel.configFile;
    if (Number.isInteger(parsed.tunnel.restartDelayMs) && parsed.tunnel.restartDelayMs > 0) cfg.tunnel.restartDelayMs = parsed.tunnel.restartDelayMs;
  }
  if (cfg.tunnel.enabled && !cfg.tunnel.name.trim()) {
    throw new Error(`config: invalid tunnel.name: ${JSON.stringify(cfg.tunnel.name)} (must be non-empty)`);
  }
  if (parsed.reasoning && typeof parsed.reasoning === 'object') {
    if (typeof parsed.reasoning.replay === 'boolean') cfg.reasoning.replay = parsed.reasoning.replay;
    if (typeof parsed.reasoning.fallbackDisabled === 'boolean') cfg.reasoning.fallbackDisabled = parsed.reasoning.fallbackDisabled;
    if (Number.isInteger(parsed.reasoning.cacheTtlMs) && parsed.reasoning.cacheTtlMs > 0) cfg.reasoning.cacheTtlMs = parsed.reasoning.cacheTtlMs;
    if (Number.isInteger(parsed.reasoning.maxEntries) && parsed.reasoning.maxEntries > 0) cfg.reasoning.maxEntries = parsed.reasoning.maxEntries;
  }
  if (parsed.log && typeof parsed.log === 'object') {
    if (typeof parsed.log.headers === 'boolean') cfg.log.headers = parsed.log.headers;
    if (typeof parsed.log.body === 'boolean') cfg.log.body = parsed.log.body;
    if (typeof parsed.log.tunnel === 'boolean') cfg.log.tunnel = parsed.log.tunnel;
    if (typeof parsed.log.upstreamErrors === 'boolean') cfg.log.upstreamErrors = parsed.log.upstreamErrors;
  }
  return cfg;
}

function buildUpstreamPath(baseUrl, reqPath) {
  let base;
  try {
    base = new URL(baseUrl).pathname.replace(/\/+$/, '');
  } catch (e) {
    throw new Error(`upstream path: invalid baseUrl: ${JSON.stringify(baseUrl)}: ${e.message}`);
  }
  if (reqPath === '/v1' || reqPath.startsWith('/v1/')) {
    return base + reqPath.slice('/v1'.length); // '/v1/chat' → base + '/chat'
  }
  return base + reqPath;
}

function filterHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!HOP_BY_HOP.includes(k.toLowerCase())) out[k.toLowerCase()] = v;
  }
  return out;
}

// Constant-time token comparison: sha256 normalizes both sides to equal-length digests, then
// timingSafeEqual, avoiding length and timing leaks.
function checkAuth(authCfg, headers) {
  if (!authCfg || !authCfg.enabled) return true;
  if (typeof authCfg.token !== 'string' || !authCfg.token) return false;
  const key = String(authCfg.header || 'authorization').toLowerCase();
  const raw = headers[key];
  if (typeof raw !== 'string' || !raw) return false;
  const m = /^Bearer\s+(.+)$/i.exec(raw.trim());
  if (!m) return false;
  const given = m[1].trim();
  if (!given) return false;
  const a = crypto.createHash('sha256').update(given, 'utf8').digest();
  const b = crypto.createHash('sha256').update(String(authCfg.token), 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

// cloudflared argument assembly: a pure function so it is easy to unit test
function buildTunnelArgs(tunnelCfg) {
  const args = ['tunnel'];
  if (tunnelCfg.configFile && String(tunnelCfg.configFile).trim()) args.push('--config', tunnelCfg.configFile);
  args.push('run', tunnelCfg.name);
  return args;
}

// ---- Derive the public Base URL Cursor must use from cloudflared config.yml ----
// Background: Cursor cannot use 127.0.0.1 (it dispatches BYOK requests server-side and its SSRF protection
// rejects private ranges), while the proxy listens on 127.0.0.1 only. The only public address is the tunnel
// ingress hostname, so read it from there instead of copying it by hand.
// Just enough hand-written scanning (zero dependencies): recognize block-style ingress list items and take
// hostname and service. Flow style (`- {hostname: x}`), anchors/aliases and multi-line scalars are not
// supported; `cloudflared tunnel create` generates block style.

// Strip wrapping quotes and inline comments from a YAML scalar; never throws (a parse failure only affects
// one startup hint)
function stripYamlScalar(raw) {
  let v = String(raw == null ? '' : raw).trim();
  if (!v) return '';
  const q = v[0];
  if (q === '"' || q === "'") {
    const end = v.indexOf(q, 1);
    return end > 0 ? v.slice(1, end) : v.slice(1); // unclosed quote: best effort
  }
  const hash = v.indexOf('#'); // YAML requires whitespace before # for a comment; here we truncate on sight
  if (hash >= 0) v = v.slice(0, hash);
  return v.trim();
}

// Returns [{ hostname, service }]: keep only entries with a hostname (the trailing catch-all ingress is
// naturally filtered out)
function parseTunnelHostnames(yamlText) {
  const entries = [];
  let inIngress = false;
  let ingressIndent = 0;
  let current = null;
  for (const rawLine of String(yamlText == null ? '' : yamlText).split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    if (!inIngress) {
      if (indent === 0 && /^ingress\s*:/.test(trimmed)) { inIngress = true; ingressIndent = indent; }
      continue;
    }
    if (indent <= ingressIndent) break; // indentation back to top level: ingress block ended
    const isItem = trimmed === '-' || trimmed.startsWith('- ');
    const kv = /^-?\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (isItem) { current = {}; entries.push(current); }
    if (!kv || !current) continue; // structurally unexpected line: skip instead of guessing ownership
    if (kv[1] === 'hostname') current.hostname = stripYamlScalar(kv[2]);
    else if (kv[1] === 'service') current.service = stripYamlScalar(kv[2]);
  }
  return entries.filter((e) => e.hostname);
}

// With several ingress entries, prefer the hostname whose service points at this proxy port, else the first
function pickPublicHost(entries, port) {
  if (!Array.isArray(entries) || !entries.length) return null;
  const re = new RegExp(`:${port}/?$`);
  const match = entries.find((e) => typeof e.service === 'string' && re.test(e.service.trim()));
  return (match || entries[0]).hostname || null;
}

// For the startup log. Any failure returns error rather than throwing: a failed derivation only affects the
// hint text and must never block the proxy from starting.
function derivePublicBaseUrl(tunnelCfg, port, readFileFn) {
  const read = readFileFn || ((p) => fs.readFileSync(p, 'utf8'));
  const cf = tunnelCfg && tunnelCfg.configFile ? String(tunnelCfg.configFile).trim() : '';
  if (!cf) return { url: null, hostname: null, error: 'tunnel.configFile not set' };
  let text;
  try {
    text = read(cf);
  } catch (e) {
    return { url: null, hostname: null, error: `cannot read ${cf}: ${e.message}` };
  }
  const hostname = pickPublicHost(parseTunnelHostnames(text), port);
  if (!hostname) return { url: null, hostname: null, error: `no ingress hostname found in ${cf}` };
  return { url: `https://${hostname}/v1`, hostname, error: null };
}

// Cursor setup hint (pure function, unit-test friendly): public Base URL + where to find the access token.
// No secret value is ever printed: cfg.apiKey and cfg.auth.token both stay out of logs.
function formatCursorSetup(cfg, publicBase) {
  const lines = [];
  if (publicBase && publicBase.url) {
    lines.push(`Cursor Base URL: ${publicBase.url}  (ingress hostname "${publicBase.hostname}" from ${cfg.tunnel.configFile})`);
  } else {
    const why = (publicBase && publicBase.error) || 'unknown reason';
    lines.push(`Cursor Base URL: unknown (${why}) -- use the tunnel's public HTTPS address + /v1; 127.0.0.1 is rejected by Cursor, see README "Public Endpoint"`);
  }
  lines.push(cfg.auth && cfg.auth.enabled
    ? 'Cursor API Key:  read PROXY_AUTH_TOKEN from .env (redacted)'
    : 'Cursor API Key:  any non-empty value (auth disabled)');
  return lines;
}

// Tunnel subprocess management: restart on crash after a delay; unrecoverable spawn failures
// (ENOENT/EACCES/EPERM: restarting is pointless) are only reported, never retried. No failure affects the
// proxy's own service.
// Listen on 'close' rather than 'exit': measured behaviour - a child exiting normally emits 'exit'+'close',
// while a spawn failure (ENOENT) emits only 'error'+'close' (no 'exit'). 'close' covers both cases uniformly
// and guarantees state.child is cleared on every path.
function startTunnel(cfg, deps = {}) {
  const spawn = deps.spawn || childProcess.spawn;
  const tunnelCfg = cfg.tunnel;
  const state = { child: null, stopped: false, restarts: 0, timer: null };

  function launch() {
    if (state.stopped) return;
    let child;
    let spawnFailed = false;
    try {
      child = spawn(tunnelCfg.binary, buildTunnelArgs(tunnelCfg), {
        stdio: cfg.log && cfg.log.tunnel ? 'inherit' : 'ignore',
      });
    } catch (e) {
      console.error(`[tunnel] failed to spawn "${tunnelCfg.binary}": ${e.message} -- proxy keeps serving without tunnel`);
      return;
    }
    state.child = child;
    child.on('error', (e) => {
      if (e && ['ENOENT', 'EACCES', 'EPERM'].includes(e.code)) spawnFailed = true;
      console.error(`[tunnel] cannot start "${tunnelCfg.binary}" (${e.code || 'error'}): ${e.message} -- check tunnel.binary / install cloudflared; proxy keeps serving`);
    });
    child.on('close', (code, signal) => {
      if (state.child === child) state.child = null;
      if (state.stopped || spawnFailed) return;
      state.restarts += 1;
      console.warn(`[tunnel] cloudflared exited (code=${code} signal=${signal}); restart #${state.restarts} in ${tunnelCfg.restartDelayMs}ms`);
      state.timer = setTimeout(launch, tunnelCfg.restartDelayMs);
      if (state.timer.unref) state.timer.unref();
    });
  }

  function stop() {
    state.stopped = true;
    if (state.timer) { clearTimeout(state.timer); state.timer = null; }
    const c = state.child;
    state.child = null;
    if (c) { try { c.kill(); } catch { /* already exited */ } }
  }

  launch();
  return { stop, state };
}

function createSessionManager(sessionCfg) {
  return { cfg: sessionCfg, entries: new Map() };
}

function resolveSession(mgr, reqHeaders) {
  if (mgr.cfg.strategy === 'static') return mgr.cfg.staticId;
  if (mgr.cfg.strategy === 'per-request') return randomUUID();
  const now = Date.now();
  // All session headers probed on one request share the same uuid: take the first valid TTL hit in
  // PROBE_HEADERS order; otherwise mint a new uuid and bind it to every header seen.
  let uuid = null;
  const seen = [];
  const collect = (names) => {
    for (const h of names) {
      const v = reqHeaders[h];
      if (typeof v !== 'string' || !v) continue;
      seen.push(v);
      if (uuid !== null) continue;
      const hit = mgr.entries.get(v);
      if (hit && now - hit.createdAt < mgr.cfg.ttlMs) uuid = hit.uuid;
    }
  };
  collect(PROBE_HEADERS);
  // The device-level fallback only participates when no session header at all was seen: it always hits,
  // and alongside a real session header it would blur the distinction between conversations.
  if (seen.length === 0) collect(DEVICE_PROBE_HEADERS);
  if (uuid === null) uuid = randomUUID();
  for (const v of seen) mgr.entries.set(v, { uuid, createdAt: now });
  return uuid;
}

const MAX_BODY = 10 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 60000;
const SESSION_HINT_STATUS = new Set([400, 401, 403]); // typical status codes of upstream session routing rejections (spec 5.4)

function redactHeaders(headers, authHeader) {
  const out = {};
  const secret = String(authHeader || 'authorization').toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    const isSecret = /^authorization$/i.test(k) || k.toLowerCase() === secret;
    out[k] = isSecret ? 'Bearer ***' : v; // logs never echo the access token / apiKey
  }
  return out;
}

function logRequest(cfg, req, sessionId) {
  const probed = [...PROBE_HEADERS, ...DEVICE_PROBE_HEADERS]
    .map((h) => {
      const v = req.headers[h];
      if (!v) return null;
      return `${DEVICE_PROBE_HEADERS.includes(h) ? `${h}(device)` : h}=${String(v).slice(0, 12)}…`;
    })
    .filter(Boolean);
  console.log(`${new Date().toISOString()} ${req.method} ${req.url} [${probed.join(' ') || 'no-session-header'}] -> ${cfg.session.header}=${sessionId}`);
  if (cfg.log.headers) console.log('  headers:', JSON.stringify(redactHeaders(req.headers, cfg.auth?.header)));
}

function sendOpenAIError(res, status, message) {
  if (res.headersSent) { res.destroy(); return; }
  const body = JSON.stringify({ error: { message, type: 'proxy_error', code: status } });
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

// ---- reasoning_content replay (A) and fallback (B) ----
// Background: in DeepSeek thinking mode, whenever a request carries tools, every historical assistant
// message must send reasoning_content back, or the upstream answers 400. Cursor speaks the standard OpenAI
// protocol and does not preserve that non-standard field, so long sessions inevitably hit it (see README).
// A: while relaying the response, extract reasoning_content out-of-band and cache it by assistant-message
// fingerprint; fill it back into the next request.
// B: if a 400 still mentions reasoning_content, inject thinking.type=disabled and retry once.

function createReasoningCache() {
  return { entries: new Map() }; // fingerprint -> { reasoning_content, createdAt }
}

// Assistant message fingerprint: ignores tool_call ids and surrounding whitespace, tolerating light
// client-side normalization of the message
function messageFingerprint(msg) {
  if (!msg || typeof msg !== 'object' || msg.role !== 'assistant') return null;
  const content = typeof msg.content === 'string' ? msg.content.trim() : '';
  const calls = Array.isArray(msg.tool_calls)
    ? msg.tool_calls.map((c) => {
      const fn = c && c.function ? c.function : {};
      return `${fn.name == null ? '' : fn.name}(${fn.arguments == null ? '' : String(fn.arguments)})`;
    })
    : [];
  if (!content && !calls.length) return null; // an empty assistant message cannot be correlated reliably
  return crypto.createHash('sha256').update(JSON.stringify([content, calls]), 'utf8').digest('hex').slice(0, 32);
}

// Non-streaming response body -> assistant message
function extractAssistantFromJson(text) {
  try {
    const j = JSON.parse(text);
    const msg = j && Array.isArray(j.choices) && j.choices[0] ? j.choices[0].message : null;
    return msg && typeof msg === 'object' ? msg : null;
  } catch { return null; }
}

// Streaming SSE -> accumulate deltas and rebuild the assistant message (reasoning_content + tool_calls)
function extractAssistantFromSse(text) {
  const out = { role: 'assistant', content: '' };
  const calls = new Map();
  let sawData = false;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    let j;
    try { j = JSON.parse(payload); } catch { continue; }
    const delta = j && Array.isArray(j.choices) && j.choices[0] ? j.choices[0].delta : null;
    if (!delta) continue;
    sawData = true;
    if (typeof delta.content === 'string') out.content += delta.content;
    if (typeof delta.reasoning_content === 'string') out.reasoning_content = (out.reasoning_content || '') + delta.reasoning_content;
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = tc && Number.isInteger(tc.index) ? tc.index : 0;
        const cur = calls.get(idx) || { name: '', arguments: '' };
        if (tc && tc.function) {
          if (typeof tc.function.name === 'string') cur.name += tc.function.name;
          if (typeof tc.function.arguments === 'string') cur.arguments += tc.function.arguments;
        }
        calls.set(idx, cur);
      }
    }
  }
  if (!sawData) return null;
  if (calls.size) out.tool_calls = [...calls.keys()].sort((a, b) => a - b).map((k) => ({ type: 'function', function: calls.get(k) }));
  return out;
}

function extractAssistant(text) {
  return extractAssistantFromJson(text) || extractAssistantFromSse(text);
}

// Cache the reasoning_content of an upstream assistant message
function rememberReasoning(cache, msg, rcfg) {
  const fp = messageFingerprint(msg);
  if (!fp || !msg || typeof msg.reasoning_content !== 'string' || !msg.reasoning_content) return false;
  cache.entries.set(fp, { reasoning_content: msg.reasoning_content, createdAt: Date.now() });
  if (cache.entries.size > rcfg.maxEntries) { // capacity limit: evict the oldest entry
    let oldestKey = null;
    let oldest = Infinity;
    for (const [k, v] of cache.entries) if (v.createdAt < oldest) { oldest = v.createdAt; oldestKey = k; }
    if (oldestKey !== null) cache.entries.delete(oldestKey);
  }
  return true;
}

function recallReasoning(cache, fp, rcfg) {
  const hit = cache.entries.get(fp);
  if (!hit) return null;
  if (Date.now() - hit.createdAt >= rcfg.cacheTtlMs) { cache.entries.delete(fp); return null; }
  return hit.reasoning_content;
}

// A: fill back. Returns { body, filled, missing }; non-JSON / non-chat / nothing to fill -> body unchanged.
function replayReasoning(buf, cache, rcfg) {
  let parsed;
  try { parsed = JSON.parse(buf.toString('utf8')); } catch { return { body: buf, filled: 0, missing: 0 }; }
  if (!parsed || !Array.isArray(parsed.messages)) return { body: buf, filled: 0, missing: 0 };
  // Only needed when the request carries tools (official docs: without tools reasoning_content is ignored
  // but still billed)
  if (!Array.isArray(parsed.tools) || !parsed.tools.length) return { body: buf, filled: 0, missing: 0 };
  let filled = 0;
  let missing = 0;
  for (const m of parsed.messages) {
    if (!m || m.role !== 'assistant') continue;
    if (typeof m.reasoning_content === 'string' && m.reasoning_content) continue;
    const fp = messageFingerprint(m);
    if (!fp) continue;
    const rc = recallReasoning(cache, fp, rcfg);
    if (rc) { m.reasoning_content = rc; filled += 1; }
    else if (Array.isArray(m.tool_calls) && m.tool_calls.length) missing += 1;
  }
  if (!filled) return { body: buf, filled: 0, missing };
  return { body: Buffer.from(JSON.stringify(parsed), 'utf8'), filled, missing };
}

// B: inject thinking disabled (returns null when unparsable; the caller falls back to plain pass-through)
function injectThinkingDisabled(buf) {
  let parsed;
  try { parsed = JSON.parse(buf.toString('utf8')); } catch { return null; }
  if (!parsed || typeof parsed !== 'object') return null;
  parsed.thinking = { type: 'disabled' };
  return Buffer.from(JSON.stringify(parsed), 'utf8');
}

function looksLikeReasoningError(text) {
  return typeof text === 'string' && /reasoning_content/i.test(text);
}

// ---- Responses API input normalization ----
// Background: Cursor sends requests in the Responses format, so tool results land in the `output` field of
// function_call_output items. The upstream schema only accepts a string or a content-parts array, while
// Cursor forwards structured tool results (MCP tools return objects) or null verbatim, so the whole request
// is rejected with 400 validation_error(input/<i>/output). The history is replayed on every turn, so that
// conversation stays blocked forever. Normalize instead of failing: objects become text, null becomes empty
// text, non-conforming parts are downgraded to text - nothing is lost.

function normalizeOutputPart(part) {
  if (typeof part === 'string') return { type: 'input_text', text: part };
  if (!part || typeof part !== 'object') return { type: 'input_text', text: part == null ? '' : String(part) };
  if (part.type === 'input_text' && typeof part.text === 'string') return part;
  if (part.type === 'text' && typeof part.text === 'string') return { type: 'input_text', text: part.text };
  if (part.type === 'input_image' && typeof part.image_url === 'string') return part;
  if (part.type === 'input_file' && (typeof part.file_data === 'string' || typeof part.file_id === 'string' || typeof part.file_url === 'string')) return part;
  if (typeof part.text === 'string') return { type: 'input_text', text: part.text };
  let text = '';
  try { text = JSON.stringify(part); } catch { text = ''; }
  return { type: 'input_text', text };
}

function normalizeOutputValue(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts = value.map(normalizeOutputPart);
    const texts = parts.map((p) => (p.type === 'input_text' ? p.text : null));
    // A pure-text array collapses into a single string: most compatible, and the model sees the same content
    if (texts.every((t) => t !== null)) return texts.join('\n');
    return parts;
  }
  if (value == null) return '';
  if (typeof value === 'object') { try { return JSON.stringify(value); } catch { return ''; } }
  return String(value);
}

// Shape summary of a value: type/key names only, never the content (logs may be shared)
function valueShape(v) {
  if (v === undefined) return 'undefined';
  if (v === null) return 'null';
  if (Array.isArray(v)) return `array(${v.length})`;
  if (typeof v === 'object') {
    const keys = Object.keys(v);
    return `object{${keys.slice(0, 8).join(',')}${keys.length > 8 ? ',…' : ''}}`;
  }
  return `${typeof v}(${String(v).slice(0, 40)})`;
}

// Normalize input[].output of a Responses request body; returns { body, changes }.
// Non-JSON / non-Responses bodies are returned untouched; when nothing changes the original Buffer is
// returned (no re-serialization).
function sanitizeResponsesInput(buf) {
  const text = buf.toString('utf8');
  if (!text.includes('"input"') || !text.includes('"output"')) return { body: buf, changes: [] };
  let parsed;
  try { parsed = JSON.parse(text); } catch { return { body: buf, changes: [] }; }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.input)) return { body: buf, changes: [] };
  const changes = [];
  parsed.input.forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return;
    if (!Object.prototype.hasOwnProperty.call(item, 'output')) return;
    const before = item.output;
    const after = normalizeOutputValue(before);
    const same = typeof before === 'string' ? after === before : JSON.stringify(before) === JSON.stringify(after);
    if (same) return;
    item.output = after;
    changes.push({ index, field: 'output', from: valueShape(before), to: valueShape(after) });
  });
  if (!changes.length) return { body: buf, changes };
  return { body: Buffer.from(JSON.stringify(parsed), 'utf8'), changes };
}

// Schema error path of an upstream 4xx (input/<i>/<field>) -> locate the matching item in the request,
// printing shape only, never content.
function describeInputItem(body, errorText) {
  const m = /input\/(\d+)\/([A-Za-z0-9_]+)/.exec(String(errorText || ''));
  if (!m) return null;
  const index = Number(m[1]);
  const field = m[2];
  let parsed;
  try { parsed = JSON.parse(body.toString('utf8')); } catch { return `input[${index}].${field}: request body is not JSON`; }
  const input = parsed && Array.isArray(parsed.input) ? parsed.input : null;
  const item = input ? input[index] : undefined;
  if (!item || typeof item !== 'object') return `input[${index}].${field}: item absent from request (input length ${input ? input.length : 'n/a'})`;
  const keys = Object.keys(item);
  return `input[${index}] type=${item.type || '-'} role=${item.role || '-'} keys=[${keys.slice(0, 10).join(',')}${keys.length > 10 ? ',…' : ''}] ${field}=${valueShape(item[field])}`;
}

function createHotReloader(cfg) {
  // Fallback: tests and external callers may build cfg directly (bypassing loadConfig). Keep the same
  // defaults as loadConfig: A off, B on.
  if (!cfg.reasoning) cfg.reasoning = { replay: false, fallbackDisabled: true, cacheTtlMs: 7200000, maxEntries: 2000 };
  return { config: cfg, sessionMgr: createSessionManager(cfg.session), reasoningCache: createReasoningCache() };
}

function proxyRequest(req, res, hot) {
  const cfg = hot.config;
  // Auth before buffering the body: on failure, do not read the body nor forward upstream
  if (!checkAuth(cfg.auth, req.headers)) {
    console.warn(`${new Date().toISOString()} ${req.method} ${req.url} 401 unauthorized (missing or invalid access token)`);
    sendOpenAIError(res, 401, 'unauthorized: missing or invalid access token');
    req.resume(); // drain the request body so the connection does not hang while the client is uploading
    return;
  }
  const chunks = [];
  let size = 0;
  let rejected = false;
  req.on('data', (c) => {
    if (rejected) return;
    size += c.length;
    if (size > MAX_BODY) {
      rejected = true;
      sendOpenAIError(res, 413, 'request body too large (proxy limit 10MB)');
      req.pause(); // stop buffering the rest so the client reads the 413 first, avoiding an immediate RST
      res.on('close', () => req.destroy()); // abort the request stream once the response is done
      return;
    }
    chunks.push(c);
  });
  req.on('error', () => {});
  req.on('end', () => {
    if (rejected) return;
    const body = Buffer.concat(chunks);
    try {
      const sessionId = resolveSession(hot.sessionMgr, req.headers);
      logRequest(cfg, req, sessionId);
      if (cfg.log.body) console.log('  body[0:2048]:', body.toString('utf8', 0, 2048));
      const headers = filterHeaders(req.headers);
      delete headers['content-length']; // Node sets it automatically from the actual forwarded bytes
      delete headers['host'];           // Node sets the upstream host automatically from baseUrl
      // The client access token is only for local auth: drop the client auth header first (overwritten
      // below when it is authorization), then write the upstream apiKey, so the token never leaves for
      // the upstream.
      delete headers[String(cfg.auth?.header || 'authorization').toLowerCase()];
      headers['authorization'] = `Bearer ${cfg.apiKey}`;
      headers[cfg.session.header] = sessionId;
      const mod = cfg.baseUrl.startsWith('https:') ? https : http;
      const MAX_CAPTURE = 2 * 1024 * 1024; // response side-channel capture limit: only for extracting
                                           // reasoning_content and diagnosing errors, never part of the relay
      const LOG_ERROR_BODY = 1000; // truncation length of the upstream error body in logs
      let currentUpReq = null;
      // Send the upstream request. With allowFallback=true, a 400 whose body mentions reasoning_content
      // re-sends once with thinking=disabled.
      const sendUpstream = (sendBody, allowFallback) => {
        const upReq = mod.request(cfg.baseUrl, {
          method: req.method,
          path: buildUpstreamPath(cfg.baseUrl, req.url),
          headers,
          timeout: UPSTREAM_TIMEOUT_MS,
        }, (upRes) => {
          const status = upRes.statusCode;
          console.log(`${new Date().toISOString()} ${req.method} ${req.url} upstream=${status}`); // spec 5.5: one upstream status line per request
          // A: capture the successful response out-of-band and extract reasoning_content for the next turn.
          // Does not block the pipe; a capture failure only affects replay.
          if (status === 200 && cfg.reasoning.replay && req.method === 'POST') {
            const cap = [];
            let capSize = 0;
            upRes.on('data', (c) => { if (capSize < MAX_CAPTURE) { cap.push(c); capSize += c.length; } });
            upRes.on('end', () => {
              try {
                const msg = extractAssistant(Buffer.concat(cap).toString('utf8'));
                if (msg && rememberReasoning(hot.reasoningCache, msg, cfg.reasoning)) {
                  console.log(`[reasoning] cached ${msg.reasoning_content.length} chars for replay`);
                }
              } catch { /* a capture failure must never affect the relay */ }
            });
          }
          // Upstream error: capture and print the error body first. The earlier 401 root cause was
          // undiagnosable precisely because the body was relayed straight through with no trace in the
          // proxy. A 400 mentioning reasoning_content is retried with the fallback (B).
          if (status >= 400) {
            const errChunks = [];
            let errSize = 0;
            upRes.on('data', (c) => { if (errSize < MAX_CAPTURE) { errChunks.push(c); errSize += c.length; } });
            upRes.on('end', () => {
              const errText = Buffer.concat(errChunks).toString('utf8');
              if (cfg.log?.upstreamErrors !== false && errText) {
                console.warn(`[upstream] ${status} body: ${errText.slice(0, LOG_ERROR_BODY)}`);
              }
              // Correlate the schema error path (input/<i>/<field>) with the request item: shape summary,
              // never content.
              const schemaDetail = describeInputItem(sendBody, errText);
              if (schemaDetail) console.warn(`[upstream] schema error -> ${schemaDetail}`);
              if (allowFallback && status === 400 && cfg.reasoning.fallbackDisabled && looksLikeReasoningError(errText)) {
                const fallback = injectThinkingDisabled(sendBody);
                if (fallback) {
                  console.warn('[reasoning] upstream 400 mentions reasoning_content; retrying once with thinking=disabled (thinking lost for this turn)');
                  sendUpstream(fallback, false);
                  return;
                }
              }
              // Hand it back to the client as-is (small body, fully captured; Node recomputes content-length)
              if (res.headersSent) { res.destroy(); return; }
              const outHeaders = filterHeaders(upRes.headers);
              delete outHeaders['content-length'];
              res.writeHead(status, outHeaders);
              res.end(errText);
            });
            upRes.on('error', () => { if (!res.headersSent) sendOpenAIError(res, 502, 'upstream response stream error'); });
            return;
          }
          res.writeHead(status, filterHeaders(upRes.headers));
          upRes.pipe(res); // pure relay: no buffering, no parsing, no reassembly
          upRes.on('error', () => res.destroy());
          if (SESSION_HINT_STATUS.has(status)) {
            console.warn(`[hint] upstream ${status}: check ${cfg.session.header} injection / upstream session routing (spec 5.4)`);
          }
        });
        currentUpReq = upReq;
        upReq.on('timeout', () => {
          sendOpenAIError(res, 504, `upstream timeout after ${UPSTREAM_TIMEOUT_MS}ms`);
          upReq.destroy();
        });
        upReq.on('error', (e) => {
          if (!res.headersSent) sendOpenAIError(res, 502, `upstream request failed: ${e.message}`);
          else res.destroy();
        });
        if (sendBody.length) upReq.write(sendBody);
        upReq.end();
      };
      res.on('close', () => {
        if (!res.writableEnded && currentUpReq) currentUpReq.destroy(); // client disconnected -> abort upstream
      });
      // A: fill reasoning_content back before forwarding (only meaningful with tools;
      // unparsable -> plain relay)
      let outBody = body;
      if (cfg.reasoning.replay && body.length) {
        const r = replayReasoning(body, hot.reasoningCache, cfg.reasoning);
        outBody = r.body;
        if (r.filled) console.log(`[reasoning] replayed reasoning_content into ${r.filled} assistant message(s)`);
        if (r.missing) console.warn(`[reasoning] ${r.missing} assistant message(s) with tool_calls lack cached reasoning_content; upstream may reject (see README known limitations)`);
      }
      // Normalize Responses tool outputs: a structured result or null makes the upstream reject the whole
      // request, and the history is replayed every turn. Without changes sanitizeResponsesInput returns the
      // original Buffer, so valid requests pay nothing.
      const sanitized = sanitizeResponsesInput(outBody);
      outBody = sanitized.body;
      for (const c of sanitized.changes) {
        console.warn(`[sanitize] input[${c.index}].${c.field}: ${c.from} -> ${c.to}`);
      }
      sendUpstream(outBody, true);
    } catch (e) {
      // Synchronous-section safety net (e.g. invalid baseUrl): never let an exception escape and crash the
      // process; answer 502 in OpenAI error format.
      sendOpenAIError(res, 502, `upstream request failed: ${e.message}`);
    }
  });
}

function createServer(hot) {
  // Unauthenticated liveness endpoint for Docker/CI healthchecks.
  // It never touches upstream or exposes any secret.
  return http.createServer((rq, rs) => {
    if (rq.method === 'GET' && (rq.url === '/health' || rq.url === '/healthz')) {
      rs.writeHead(200, { 'content-type': 'application/json' });
      rs.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    return proxyRequest(rq, rs, hot);
  });
}

const CONFIG_DEBOUNCE_MS = 300;
const SESSION_GC_INTERVAL_MS = 3600000;

function applyHotConfig(hot, file) {
  try {
    const next = loadConfig(file, process.env);
    hot.config = next;
    hot.sessionMgr.cfg = next.session; // session strategy/header/TTL hot reload, mapping preserved
    return { ok: true, config: next };
  } catch (e) {
    console.warn(`[hot-reload] keep old config: ${e.message}`);
    return { ok: false, error: e.message };
  }
}

function cleanupSessionMap(mgr) {
  const now = Date.now();
  let removed = 0;
  for (const [k, v] of mgr.entries) {
    if (now - v.createdAt >= mgr.cfg.ttlMs) { mgr.entries.delete(k); removed++; }
  }
  return removed;
}

function watchConfig(file, onChange) {
  let timer = null;
  let watcher;
  try {
    watcher = fs.watch(file, () => {
      clearTimeout(timer);
      timer = setTimeout(() => onChange(file), CONFIG_DEBOUNCE_MS);
    });
  } catch (e) {
    // ENOSPC (inotify watch limit) must not prevent the proxy from starting.
    console.warn(`[hot-reload] disabled: cannot watch ${file}: ${e.message}`);
    return null;
  }
  watcher.on('error', (e) => console.warn(`[hot-reload] watcher error: ${e.message}`)); // degrade to a warning when the config file disappears, instead of crashing on an uncaught exception
  return watcher;
}

function main() {
  loadDotEnv(path.join(__dirname, '.env'));
  const configFile = path.join(__dirname, 'config.json');
  if (!fs.existsSync(configFile)) {
    console.error(`config.json not found at ${configFile}. Copy .env.example to .env, fill the secrets, then create config.json.`);
    process.exit(1);
  }
  let cfg;
  try {
    cfg = loadConfig(configFile, process.env);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  const hot = createHotReloader(cfg);
  const srv = createServer(hot);
  // Optional listen host override (e.g. a tailnet address) without hardcoding an IP in source.
  const listenHost = (typeof process.env.COP_LISTEN_HOST === 'string' && process.env.COP_LISTEN_HOST.trim())
    ? process.env.COP_LISTEN_HOST.trim() : '127.0.0.1';
  srv.listen(cfg.port, listenHost, () => {
    console.log(`cursor-opencode-proxy listening on http://${listenHost}:${cfg.port}`);
    console.log(`upstream: ${cfg.baseUrl} | session: ${cfg.session.strategy} via header "${cfg.session.header}"`);
    console.log(cfg.auth.enabled
      ? `auth: enabled via header "${cfg.auth.header}"`
      : 'auth: disabled (anyone who can reach this port can use your upstream key)');
    // Cursor requires a public HTTPS address: 127.0.0.1 is rejected by its server-side SSRF protection.
    // That address can only come from the tunnel ingress, so derive it from config.yml; a failed
    // derivation is only a hint and never blocks startup.
    for (const line of formatCursorSetup(cfg, derivePublicBaseUrl(cfg.tunnel, cfg.port))) console.log(line);
  });
  srv.on('error', (e) => {
    console.error(`listen failed: ${e.message} (change port in config.json or COP_PORT env)`);
    process.exit(1);
  });

  let tunnel = null;
  if (cfg.tunnel.enabled) {
    tunnel = startTunnel(cfg, {});
    console.log(`[tunnel] starting: ${cfg.tunnel.binary} ${buildTunnelArgs(cfg.tunnel).join(' ')}`);
  } else {
    console.log('[tunnel] disabled (set tunnel.enabled=true to auto-start cloudflared)');
  }

  const shutdown = () => {
    if (tunnel) tunnel.stop();
    srv.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref(); // safety net: exit even if close hangs
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('exit', () => { if (tunnel) tunnel.stop(); }); // synchronous cleanup, no orphan cloudflared

  watchConfig(configFile, () => {
    const r = applyHotConfig(hot, configFile);
    if (r.ok) console.log(`[hot-reload] applied: baseUrl=${r.config.baseUrl} session=${r.config.session.strategy} (port change requires restart)`);
  });
  setInterval(() => {
    const n = cleanupSessionMap(hot.sessionMgr);
    if (n) console.log(`[gc] removed ${n} expired session entries`);
  }, SESSION_GC_INTERVAL_MS).unref();
}

if (require.main === module) main();

module.exports = {
  loadConfig, buildUpstreamPath, filterHeaders, createSessionManager, resolveSession,
  createHotReloader, proxyRequest, createServer, applyHotConfig, cleanupSessionMap, watchConfig,
  checkAuth, buildTunnelArgs, startTunnel,
  parseTunnelHostnames, pickPublicHost, derivePublicBaseUrl, formatCursorSetup,
  createReasoningCache, messageFingerprint, extractAssistant, extractAssistantFromJson, extractAssistantFromSse,
  rememberReasoning, recallReasoning, replayReasoning, injectThinkingDisabled, looksLikeReasoningError,
  normalizeOutputPart, normalizeOutputValue, valueShape, sanitizeResponsesInput, describeInputItem,
};

import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createHttpsServer, ServerOptions } from 'node:https';
import type { Backend } from './backend';
import { MAX_BYTES, PROTOCOL, SyncError, assertId } from '../shared/protocol';
import type { Distribution } from './distribution';
import { AdminController, AdminOptions } from './admin';

async function body(req: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw new SyncError('body_too_large', '请求超过大小限制', 413);
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(value));
}
async function readJson(req: IncomingMessage): Promise<any> {
  try { return JSON.parse((await body(req, 32 * 1024)).toString('utf8')); }
  catch (e) { if (e instanceof SyncError) throw e; throw new SyncError('invalid_json', 'JSON 无效', 400); }
}
export function checkRate(limits: Map<string, {count: number; until: number}>, key: string, now: number): boolean {
  if (!limits.has(key) && limits.size >= 1000) {
    for (const [name, bucket] of limits) if (bucket.until <= now) limits.delete(name);
    if (limits.size >= 1000) return false;
  }
  const bucket = limits.get(key) ?? {count: 0, until: now + 60000};
  if (bucket.until <= now) { bucket.count = 0; bucket.until = now + 60000; }
  bucket.count++; limits.set(key, bucket);
  return bucket.count <= (key.endsWith(':pair') ? 10 : 1200);
}
const ipPattern = /^(?:[0-9]{1,3}(?:\.[0-9]{1,3}){3}|[0-9a-fA-F:.]{2,45})$/;
/** A timer that never keeps the process alive on its own. */
const idle = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, Math.max(0, ms)).unref(); });
/** `::ffff:127.0.0.1` and `127.0.0.1` must compare as the same peer. */
const normalizeAddress = (value: string) => value.toLowerCase().replace(/^::ffff:/, '');
export type TrustProxy = false | true | string[];

/** Longest hold a client may request. Kept under the 30 s request timeout and
 *  comfortably under a reverse proxy's usual 60 s read timeout. */
export const MAX_CHANGES_WAIT_SECONDS = 10;

/**
 * `wait` is in seconds. Absent, zero, negative or malformed values keep the
 * historical immediate response so older clients are unaffected.
 */
export function parseChangesWait(value: string | null): number {
  if (value === null) return 0;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.min(Math.ceil(seconds), MAX_CHANGES_WAIT_SECONDS);
}
/**
 * Parses SYNC_TRUST_PROXY. Unset/`false` keeps the socket address. `true` trusts
 * any peer (only for isolated networks). A comma separated list of proxy
 * addresses trusts the header only when the connection comes from one of them.
 */
export function parseTrustProxy(value: string | undefined): TrustProxy {
  const text = (value ?? '').trim();
  if (!text || text === 'false') return false;
  if (text === 'true') return true;
  const list = text.split(',').map(item => normalizeAddress(item.trim())).filter(Boolean);
  return list.length ? list : false;
}
/**
 * The socket address, unless a trusted proxy is configured. In that case the
 * right-most X-Forwarded-For hop is used: a proxy that appends to the header
 * always appends the address it really received the request from, so client
 * supplied entries earlier in the list cannot be used to dodge rate limits.
 */
export function clientAddress(req: IncomingMessage, trustProxy: TrustProxy): string {
  const socket = req.socket.remoteAddress ?? 'unknown';
  if (!trustProxy) return socket;
  if (Array.isArray(trustProxy) && !trustProxy.includes(normalizeAddress(socket))) return socket;
  const header = req.headers['x-forwarded-for'];
  const raw = Array.isArray(header) ? header[header.length - 1] : header;
  if (typeof raw !== 'string') return socket;
  const hops = raw.split(',');
  const candidate = hops[hops.length - 1].trim();
  return ipPattern.test(candidate) ? normalizeAddress(candidate) : socket;
}
export function makeServer(store: Backend, tls?: ServerOptions, distribution?: Distribution, adminOptions?: AdminOptions, options?: { trustProxy?: TrustProxy }) {
  const admin = new AdminController(store, adminOptions);
  const limits = new Map<string, { count: number; until: number }>();
  const trustProxy: TrustProxy = options?.trustProxy ?? false;
  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const ip = clientAddress(req, trustProxy);
      const url = new URL(req.url ?? '/', 'http://localhost');
      const now = Date.now();
      const key = ip + (url.pathname === '/v1/pair' ? ':pair' : ':api');
      if (!checkRate(limits, key, now)) {
        res.setHeader('Retry-After', '60'); throw new SyncError('rate_limited', '请求过于频繁，请稍后重试', 429);
      }
      if (req.method === 'GET' && url.pathname === '/v1/health') { await store.health(); return json(res, 200, { ok: true, protocol: PROTOCOL, backend: store.kind, longPoll: MAX_CHANGES_WAIT_SECONDS }); }
      if (await admin.handle(req, res, url, ip)) return;
      if (req.method === 'GET' && distribution?.serve(url.pathname, res)) return;
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(303, { Location: '/admin/', 'Cache-Control': 'no-store' }); res.end(); return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/pair') {
        const data = await readJson(req);
        if (typeof data?.code !== 'string' || typeof data?.deviceName !== 'string') throw new SyncError('invalid_pair', '配对参数无效', 400);
        return json(res, 201, await store.pair(data.code.replace(/\s|-/g, ''), data.deviceName, data.requestId));
      }
      const auth = await store.authenticate((req.headers.authorization ?? '').replace(/^Bearer /, ''));
      admin.observeDevice(auth.deviceId);
      const match = /^\/v1\/vaults\/([a-zA-Z0-9_-]+)\/(state|changes|commits|reconcile|objects|history|check)(?:\/([a-zA-Z0-9_-]+))?$/.exec(url.pathname);
      if (!match) throw new SyncError('not_found', '接口不存在', 404);
      const [, vaultId, action, target] = match; assertId(vaultId);
      if (vaultId !== auth.vaultId) throw new SyncError('forbidden', '设备无权访问此 Vault', 403);
      if (admin.isRestoring(vaultId)) throw new SyncError('restore_busy', '管理员正在恢复仓库，同步将稍后重试', 503);
      if (req.method === 'GET' && action === 'state' && !target) return json(res, 200, await store.snapshot(vaultId));
      if (req.method === 'GET' && action === 'changes' && !target) {
        const after = url.searchParams.get('after') ?? 0;
        const epoch = url.searchParams.get('epoch') ?? '';
        const wait = parseChangesWait(url.searchParams.get('wait'));
        let page = await store.changes(vaultId, after, epoch);
        if (wait > 0) {
          const deadline = Date.now() + wait * 1000;
          while (!page.changes.length && !page.more && !res.destroyed) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) break;
            const started = Date.now();
            await store.waitForChange(vaultId, page.cursor, epoch, remaining);
            if (res.destroyed) return;
            page = await store.changes(vaultId, page.cursor, epoch);
            // A wake caused by a document that does not belong to this vault (the
            // CouchDB changes feed is database-wide) must not become a busy loop.
            if (!page.changes.length && !page.more && Date.now() - started < 50 && deadline > Date.now()) await idle(Math.min(100, deadline - Date.now()));
          }
        }
        return json(res, 200, page);
      }
      if (action === 'objects' && target) {
        if (req.method === 'PUT') { await store.putObject(vaultId, target, await body(req, MAX_BYTES)); return json(res, 200, { ok: true }); }
        if (req.method === 'GET') {
          const data = await store.getObject(vaultId, target);
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
          res.end(data); return;
        }
      }
      if (req.method === 'POST' && action === 'commits' && !target) return json(res, 201, await store.commit(vaultId, await readJson(req), auth.deviceId));
      if (req.method === 'POST' && action === 'reconcile' && !target) {
        const value = await readJson(req), heads = value?.expectedHeads;
        if (!Array.isArray(heads) || heads.length > 32 || new Set(heads).size !== heads.length) throw new SyncError('invalid_heads', '覆盖计划无效，请重新预览', 400);
        heads.forEach(assertId);
        return json(res, 201, await store.commit(vaultId, value.revision, auth.deviceId, heads));
      }
      if (req.method === 'POST' && action === 'check' && !target) return json(res, 200, { known: await store.known(vaultId, (await readJson(req))?.revisions) });
      if (req.method === 'GET' && action === 'history' && target) {
        const before = url.searchParams.get('before') ?? undefined;
        return json(res, 200, { revisions: await store.history(vaultId, target, before) });
      }
      throw new SyncError('not_found', '接口不存在', 404);
    } catch (e) {
      if (res.headersSent || res.destroyed) return;
      if (e instanceof SyncError) return json(res, e.status, { code: e.code, message: e.message });
      // Never return request headers, tokens, filesystem paths or SQL diagnostics.
      json(res, 500, { code: 'server_error', message: '服务器处理失败，请检查磁盘与服务状态' });
    }
  };
  const server = tls ? createHttpsServer(tls, handler) : createServer(handler);
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;
  server.maxHeadersCount = 30;
  return server;
}

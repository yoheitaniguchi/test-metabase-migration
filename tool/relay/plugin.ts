/// <reference types="node" />
// 開発サーバーの中継（K-1、2-1）。起動時にサイト定義（sites.json）を読み、/site/<サイト名>/... をそのサイトの Metabase へ中継する。
// - 定義にないサイトには中継しない（任意の URL に中継できる形にはしない）
// - セッションは画面がサイトごとにメモリ上だけで持つ（K-3）。中継はセッションを持たず、クッキーも通さない
// - 画面は GET /relay/sites でサイトの一覧を受け取る

import { readFileSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { resolve } from 'node:path';
import type { Plugin } from 'vite';
import { parseSites, routeOf, SITES_PATH, targetUrl, withinSite, type Site } from '../src/relay/sites.ts';

// 送らない見出し。クッキーは使わない（2 台同時接続で上書きされる不具合の対策を引き継ぐ）。
// host は中継先のものにする。origin・referer は作業用 PC の画面の場所なので送らない
const DROP_REQUEST = new Set(['host', 'cookie', 'origin', 'referer', 'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade']);
const DROP_RESPONSE = new Set(['set-cookie', 'connection', 'keep-alive', 'transfer-encoding']);

const sendJson = (res: ServerResponse, status: number, body: unknown) => {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
};

// サイト定義のファイルを読む。既定の場所（tool/sites.json）にファイルがないときは空（画面で「サイト定義がない」と出す）。
// 場所を指定したのにない（打ち間違いなど）、読めない（権限・フォルダを指したなど）ときは、起動を止める
export function loadSites(file: string, explicit = false): { sites: Site[]; problem: string | null } {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' && !explicit) return { sites: [], problem: `サイト定義（${file}）がありません。sites.example.json を元に作ってください` };
    throw new Error(
      code === 'ENOENT' ? `SITES_FILE に指定したサイト定義（${file}）がありません` : `サイト定義（${file}）を読めません（${code ?? String(e)}）`,
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`サイト定義（${file}）が JSON として読めません`);
  }
  return { sites: parseSites(json), problem: null };
}

function forward(req: IncomingMessage, res: ServerResponse, site: Site, path: string) {
  const url = new URL(targetUrl(site, path));
  if (!withinSite(site, url)) return sendJson(res, 400, { message: `「${site.name}」の URL の外へは中継しません` });
  const headers: OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !DROP_REQUEST.has(k)) headers[k] = v;
  headers['host'] = url.host;
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const up = send(url, { method: req.method, headers }, (r) => {
    const out: OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(r.headers)) if (v !== undefined && !DROP_RESPONSE.has(k)) out[k] = v;
    res.writeHead(r.statusCode ?? 502, out);
    r.on('error', (e) => res.destroy(e)); // 返す途中で中継先が切れたとき
    r.pipe(res);
  });
  up.on('error', (e) => {
    if (res.headersSent) res.destroy(e);
    else sendJson(res, 502, { message: `「${site.name}」の Metabase（${site.url}）に接続できません：${e.message}` });
  });
  // 画面が呼び出しを止めたら、中継も止める
  res.on('close', () => {
    if (!res.writableFinished) up.destroy();
  });
  req.pipe(up);
}

// 中継の本体（テストから直接呼べるように分けている）
export function relayMiddleware(state: { sites: Site[]; problem: string | null }) {
  return (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const url = req.url ?? '';
    if (url === SITES_PATH || url.startsWith(`${SITES_PATH}?`)) {
      if (req.method !== 'GET') return sendJson(res, 405, { message: 'GET だけを受け付けます' });
      return sendJson(res, 200, { sites: state.sites, problem: state.problem });
    }
    const route = routeOf(state.sites, url);
    if (!route) return next();
    if (!route.ok) return sendJson(res, route.status, { message: route.error });
    forward(req, res, route.site, route.path);
  };
}

// Vite のプラグイン。サイト定義の場所は環境変数 SITES_FILE か、tool/sites.json
export function siteRelay(): Plugin {
  let state: { sites: Site[]; problem: string | null } = { sites: [], problem: null };
  const load = (root: string) => {
    const given = process.env['SITES_FILE'];
    const file = resolve(root, given || 'sites.json');
    state = loadSites(file, !!given);
    if (state.problem) console.warn(`[中継] ${state.problem}`);
    else console.info(`[中継] サイト定義を読みました：${state.sites.map((s) => `${s.name}（${s.environment}）`).join('、')}`);
  };
  return {
    name: 'site-relay',
    apply: 'serve',
    configResolved(c) {
      if (process.env['VITEST']) return; // 単体テストでは読まない
      load(c.root);
    },
    configureServer(server) {
      server.middlewares.use(relayMiddleware(state));
    },
    configurePreviewServer(server) {
      server.middlewares.use(relayMiddleware(state));
    },
  };
}

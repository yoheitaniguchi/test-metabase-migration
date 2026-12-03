/// <reference types="node" />
// 開発サーバーの中継を、偽の Metabase（ローカルの HTTP サーバー）に向けて確かめる（2-1）
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadSites, relayMiddleware } from '../relay/plugin';
import { parseSites, siteBase, SITES_PATH } from '../src/relay/sites';

const listen = (s: Server) => new Promise<number>((ok) => s.listen(0, '127.0.0.1', () => ok((s.address() as AddressInfo).port)));
const close = (s: Server) => new Promise<void>((ok) => s.close(() => ok()));

let seen: { url: string; method: string; headers: IncomingHttpHeaders; body: string }[] = [];
const upstreams: Server[] = [];
let relay: Server;
let base = '';

beforeAll(async () => {
  // サイトごとの偽の Metabase。どのサイトに届いたかを返す
  const ports: number[] = [];
  for (const name of ['one', 'two']) {
    const s = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seen.push({ url: req.url ?? '', method: req.method ?? '', headers: req.headers, body });
        res.setHeader('set-cookie', 'metabase.SESSION=abc');
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ site: name, path: req.url }));
      });
    });
    upstreams.push(s);
    ports.push(await listen(s));
  }
  const sites = parseSites({
    sites: [
      { name: 'site-1', environment: '検証', url: `http://127.0.0.1:${ports[0]}` },
      { name: 'site-2', environment: '本番', url: `http://127.0.0.1:${ports[1]}/` },
      { name: '大阪 サイト', environment: '本番', url: `http://127.0.0.1:${ports[1]}` },
    ],
  });
  const mw = relayMiddleware({ sites, problem: null });
  relay = createServer((req, res) => mw(req, res, () => res.writeHead(418).end('next')));
  base = `http://127.0.0.1:${await listen(relay)}`;
});

afterAll(async () => {
  await Promise.all([relay, ...upstreams].map(close));
});

describe('開発サーバーの中継', () => {
  it('サイトの一覧を返す', async () => {
    const r = await fetch(base + SITES_PATH);
    const j = (await r.json()) as { sites: { name: string; environment: string }[]; problem: string | null };
    expect(j.sites.map((s) => [s.name, s.environment])).toEqual([
      ['site-1', '検証'],
      ['site-2', '本番'],
      ['大阪 サイト', '本番'],
    ]);
    expect(j.problem).toBeNull();
    expect((await fetch(base + SITES_PATH, { method: 'POST' })).status).toBe(405);
  });

  it('サイトごとに宛先を振り分け、中身と見出しをそのまま渡す。クッキーは通さない', async () => {
    seen = [];
    const r1 = await fetch(`${base}${siteBase('site-1')}/api/session`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'metabase.SESSION=leak',
        origin: 'http://localhost:5174',
        referer: 'http://localhost:5174/',
        'x-metabase-session': 's1',
      },
      body: JSON.stringify({ username: 'admin@example.com' }),
    });
    expect(await r1.json()).toEqual({ site: 'one', path: '/api/session' });
    expect(r1.headers.get('set-cookie')).toBeNull();
    const r2 = await fetch(`${base}${siteBase('site-2')}/api/user/current?x=1`, { headers: { 'x-metabase-session': 's2' } });
    expect(await r2.json()).toEqual({ site: 'two', path: '/api/user/current?x=1' });

    expect(seen[0]).toMatchObject({ method: 'POST', body: '{"username":"admin@example.com"}' });
    expect(seen[0]!.headers['x-metabase-session']).toBe('s1');
    expect(seen[0]!.headers['cookie']).toBeUndefined();
    expect(seen[0]!.headers['origin']).toBeUndefined();
    expect(seen[0]!.headers['referer']).toBeUndefined();
    // サイトごとのセッションは、そのサイトにだけ届く
    expect(seen[1]!.headers['x-metabase-session']).toBe('s2');
    expect(seen[0]!.headers['host']).toBe(new URL(`http://127.0.0.1:${(upstreams[0]!.address() as AddressInfo).port}`).host);
  });

  it('日本語のサイト名でも中継する', async () => {
    const r = await fetch(`${base}${siteBase('大阪 サイト')}/api/health`);
    expect(await r.json()).toEqual({ site: 'two', path: '/api/health' });
  });

  it('.. でサイトの URL の外へ抜けようとしたら、中継しない', async () => {
    seen = [];
    // fetch は URL の .. を先に畳むので、パスをそのまま送る
    const raw = (path: string) =>
      new Promise<number>((ok, ng) =>
        request({ host: '127.0.0.1', port: new URL(base).port, path }, (r) => (r.resume(), ok(r.statusCode ?? 0)))
          .on('error', ng)
          .end(),
      );
    expect(await raw('/site/site-1/api/%2e%2e/x')).toBe(400);
    expect(await raw('/site/site-1/../../x')).toBe(400);
    expect(seen).toEqual([]);
  });

  it('定義にないサイトには中継しない', async () => {
    seen = [];
    const r = await fetch(`${base}/site/site-3/api/session`);
    expect(r.status).toBe(404);
    expect(((await r.json()) as { message: string }).message).toContain('サイト定義にない');
    expect(seen).toEqual([]);
  });

  it('/site/ で始まらないものは、開発サーバーのほかの処理に回す', async () => {
    expect((await fetch(`${base}/src/main.tsx`)).status).toBe(418);
  });

  it('つながらないときは 502 で理由を返す', async () => {
    const mw = relayMiddleware({ sites: parseSites({ sites: [{ name: 'down', environment: '検証', url: 'http://127.0.0.1:9' }] }), problem: null });
    const s = createServer((req, res) => mw(req, res, () => res.end()));
    const p = await listen(s);
    const r = await fetch(`http://127.0.0.1:${p}/site/down/api/health`);
    expect(r.status).toBe(502);
    expect(((await r.json()) as { message: string }).message).toContain('接続できません');
    await close(s);
  });
});

describe('サイト定義のファイル', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sites-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  it('既定の場所にないときは空にして、理由を返す（開発サーバーは起動する）', () => {
    expect(loadSites(join(dir, 'none.json'))).toMatchObject({ sites: [], problem: expect.stringContaining('sites.example.json') });
  });
  it('SITES_FILE で指定したのにない、読めないときは起動を止める', () => {
    expect(() => loadSites(join(dir, 'none.json'), true)).toThrow('SITES_FILE に指定したサイト定義');
    mkdirSync(join(dir, 'folder.json'));
    expect(() => loadSites(join(dir, 'folder.json'))).toThrow('を読めません（EISDIR）');
  });
  it('JSON として読めない・中身が正しくないときは起動を止める', () => {
    writeFileSync(join(dir, 'bad.json'), '{');
    expect(() => loadSites(join(dir, 'bad.json'))).toThrow('JSON として読めません');
    writeFileSync(join(dir, 'empty.json'), '{"sites":[]}');
    expect(() => loadSites(join(dir, 'empty.json'))).toThrow('1 つもありません');
  });
});

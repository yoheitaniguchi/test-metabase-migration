// 記録に残す、サイトと実行者（F-8、R3・R5）

import type { Executor, SiteInfo } from '../core/backup';
import type { Metabase } from './metabase';

// name はサイト定義（sites.json）の名前。uuid は Metabase の site-uuid（同じ Metabase かを見分ける）
export const siteInfo = async (mb: Pick<Metabase, 'url' | 'siteUuid'>, name: string): Promise<SiteInfo> => ({
  name,
  uuid: (await mb.siteUuid()) || null,
  url: mb.url,
});

// ログインした作業用管理者のメールアドレス（R3）。
// API キーでつないだときは、Metabase から見た実行者はキーなので、キーの名前を残す（R5。だれが実行したかは残らない）
export async function executorOf(mb: Pick<Metabase, 'auth' | 'currentUser'>): Promise<Executor> {
  const u = await mb.currentUser();
  if (mb.auth.kind === 'api-key') return { via: 'api-key', label: u.common_name || u.email || 'API キー' };
  return { via: 'session', email: u.email };
}

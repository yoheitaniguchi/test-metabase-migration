// 構成の出力の画面（F-3、#31）。つないでいるサイトの構成を K-5 の範囲で読み出し、JSON で保存する。書き込みはしない。
// 途中で止めたら、読み出しかけたものは使わない（何も出さない）。保存する前に、秘密情報が残っていないかを確かめる

import { useEffect, useRef, useState } from 'react';
import { readConfig, ReadStopped } from '../../api/configRead';
import type { Metabase } from '../../api/metabase';
import { buildConfigExport, secretProblems, type ConfigExport } from '../../core/configExport';
import type { Site } from '../../relay/sites';
import { Badge, Counts, Notice, downloadJson, stamp } from '../../ui/ui';
import { currentSite } from '../switchModel';
import { useWork } from '../work';
import { CompareView } from './CompareView';

export const configFileName = (site: Site, at: string) => `config-${site.name}-${at}.json`;

export function ExportView({ mb, site, siteUuid }: { mb: Metabase; site: Site; siteUuid: string }) {
  const { setWork } = useWork();
  const [out, setOut] = useState<ConfigExport | null>(null);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [saved, setSaved] = useState(false);
  const [reading, setReading] = useState(false);
  const stop = useRef<AbortController | null>(null);
  // 読み出しの途中で画面が消えたら（つなぎ直しなど）、裏の読み出しも止める
  useEffect(() => () => stop.current?.abort(), []);

  const read = async () => {
    const ctrl = new AbortController();
    stop.current = ctrl;
    setReading(true);
    setWork((w) => ({ ...w, busy: '構成の読み出し' }));
    setOut(null);
    setSaved(false);
    setError('');
    setNotice('');
    try {
      const raw = await readConfig(mb.withSignal(ctrl.signal), { onProgress: setProgress, shouldStop: () => ctrl.signal.aborted });
      setOut(buildConfigExport(raw, currentSite(site, siteUuid), new Date()));
    } catch (e) {
      if (ctrl.signal.aborted || e instanceof ReadStopped) setNotice('読み出しを途中で止めました。読み出しかけたものは使いません。');
      else setError(`読み出せませんでした：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      stop.current = null;
      setReading(false);
      setProgress('');
      setWork((w) => ({ ...w, busy: '' }));
    }
  };

  const leaks = out ? secretProblems(out) : [];

  return (
    <section>
      <h2>構成の出力</h2>
      <p className="lead">
        サイト「{site.name}」の構成（データソース、コレクション、質問・モデル、ダッシュボード、セグメント・メトリック、テーブル・列のメタデータ、権限）を読み出して、JSON で保存します。棚卸し・差分確認・付け替えの前の記録に使うもので、ここから元に戻すことはできません。ユーザー・サイトの設定・パスワードは出しません。
      </p>
      <div className="actions">
        {/* 読み出したあとの主な操作は「構成を保存」。読み直しは、読み出したものを捨てるので控えめに出す */}
        <button className={out ? undefined : 'primary'} disabled={reading} onClick={() => void read()}>
          {reading ? '読み出しています…' : out ? 'もう一度読み出す' : '構成を読み出す'}
        </button>
        {reading && (
          <button className="secondary" onClick={() => stop.current?.abort()}>
            途中で止める
          </button>
        )}
        {reading && progress && <span className="muted small">{progress}</span>}
      </div>
      {notice && <Notice tone="warn">{notice}</Notice>}
      {error && <Notice tone="bad">{error}</Notice>}
      {out && (
        <>
          <Counts
            items={[
              ['データソース', out.databases.length],
              ['テーブル', out.tables.length],
              ['コレクション', out.collections.length],
              ['質問・モデル', out.cards.length],
              ['ダッシュボード', out.dashboards.length],
              ['セグメント', out.segments.length],
              ['メトリック', out.metrics.length],
              ['権限のグループ', out.permissions.groups.length],
            ]}
          />
          {leaks.length > 0 ? (
            <Notice tone="bad">秘密情報が残っているおそれがあるので、保存しません：{leaks.join('／')}</Notice>
          ) : (
            <div className="actions">
              <button
                className="primary"
                onClick={() => {
                  downloadJson(configFileName(site, stamp()), out);
                  setSaved(true);
                }}
              >
                構成を保存
              </button>
              {saved && <Badge tone="ok">保存しました</Badge>}
            </div>
          )}
          {(out.excluded.collections > 0 || out.excluded.cards > 0 || out.excluded.dashboards > 0) && (
            <Notice tone="info">
              個人用コレクションなど対象外のコレクションとその中身（コレクション {out.excluded.collections} 件・質問 {out.excluded.cards} 件・ダッシュボード {out.excluded.dashboards} 件）は出していません。
            </Notice>
          )}
          <h3>出力に付けた注記</h3>
          <ul className="small">
            {out.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
          <p className="muted small">保存したファイルは作業用 PC の work/ に置き、リポジトリには入れないでください。形と決めごとは docs/tool/config-export.md にあります。</p>
        </>
      )}
      <CompareView />
    </section>
  );
}

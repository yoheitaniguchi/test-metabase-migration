// 最初の画面：何をするかを選ぶ

import { useState } from 'react';
import App from './App';
import MigrateApp from './MigrateApp';

type Mode = 'switch' | 'migrate';

export default function Root() {
  const [mode, setMode] = useState<Mode | null>(null);
  if (mode === 'switch') return <App onHome={() => setMode(null)} />;
  if (mode === 'migrate') return <MigrateApp onHome={() => setMode(null)} />;
  return (
    <main className="home">
      <h1>Metabase の移行</h1>
      <p className="lead">何をするかを選んでください。</p>
      <div className="choices">
        <button className="choice" onClick={() => setMode('switch')}>
          <strong>データソースの付け替え</strong>
          <span>同じ Metabase の中で、旧データソースを使う質問・ダッシュボード・メタデータ・権限を、新データソースへ向け直します。</span>
        </button>
        <button className="choice" onClick={() => setMode('migrate')}>
          <strong>環境の移行</strong>
          <span>
            旧 Metabase の中身を新 Metabase へ移します（Python の移行スクリプトと同じこと）。今は、読み出しと棚卸しの一覧までできます。
          </span>
        </button>
      </div>
    </main>
  );
}

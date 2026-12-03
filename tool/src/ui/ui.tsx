// 画面の部品（表、印、ファイルの保存と読み込み）。app/src/ui.tsx から移したもの

import type { ReactNode } from 'react';

export function Badge({ tone, children }: { tone: 'ok' | 'warn' | 'bad' | 'info'; children: ReactNode }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export function Notice({ tone, children }: { tone: 'warn' | 'bad' | 'info' | 'ok'; children: ReactNode }) {
  return <div className={`notice notice-${tone}`}>{children}</div>;
}

export function Counts({ items }: { items: [string, number | string][] }) {
  return (
    <div className="counts">
      {items.map(([label, n]) => (
        <div key={label} className="count">
          <div className="count-n">{n}</div>
          <div className="count-label">{label}</div>
        </div>
      ))}
    </div>
  );
}

export function Tabs<T extends string>({
  tabs,
  value,
  onChange,
}: {
  tabs: [T, string][];
  value: T;
  onChange: (t: T) => void;
}) {
  return (
    <div className="tabs" role="tablist">
      {tabs.map(([k, label]) => (
        <button key={k} role="tab" aria-selected={value === k} className={value === k ? 'tab tab-on' : 'tab'} onClick={() => onChange(k)}>
          {label}
        </button>
      ))}
    </div>
  );
}

export function downloadJson(name: string, data: unknown) {
  downloadText(name, JSON.stringify(data, null, 2), 'application/json');
}

export function downloadText(name: string, text: string, type: string) {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  // 画面に置いてから押さないと、ファイル名が使われないブラウザがある
  document.body.appendChild(a);
  a.click();
  a.remove();
  // すぐに解放すると、保存が始まる前に消えてしまうブラウザがある
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function readFileText(file: File): Promise<string> {
  return file.text();
}

export const stamp = (d = new Date()) =>
  `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(
    d.getHours(),
  ).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;

export function JsonDiff({ before, after }: { before: unknown; after: unknown }) {
  const b = JSON.stringify(before, null, 2).split('\n');
  const a = JSON.stringify(after, null, 2).split('\n');
  return (
    <div className="diff">
      <div>
        <div className="diff-head">書き換える前</div>
        <pre>
          {b.map((line, i) => (
            <div key={i} className={a[i] !== line ? 'diff-del' : undefined}>
              {line}
            </div>
          ))}
        </pre>
      </div>
      <div>
        <div className="diff-head">書き換えたあと</div>
        <pre>
          {a.map((line, i) => (
            <div key={i} className={b[i] !== line ? 'diff-add' : undefined}>
              {line}
            </div>
          ))}
        </pre>
      </div>
    </div>
  );
}

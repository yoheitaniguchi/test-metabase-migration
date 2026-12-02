import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

// 画面は段階 2 で作る。段階 1 は芯（src/core/）の移植と CI の土台だけ
function App() {
  return (
    <main>
      <h1>Metabase DB 移行支援ツール</h1>
      <p>準備中です（段階 1）。</p>
    </main>
  );
}

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

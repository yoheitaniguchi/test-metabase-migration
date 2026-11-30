#!/usr/bin/env bash
# 手順書の Markdown から、説明用の HTML（1 ファイル）を作る。
# 必要なもの: pandoc 3.x
# 使い方: リポジトリの一番上で  bash scripts/build_html.sh
set -euo pipefail

cd "$(dirname "$0")/.."

pandoc docs/metabase-migration-runbook.md \
  --from markdown \
  --to html5 \
  --standalone \
  --embed-resources \
  --template docs/assets/template.html \
  --css docs/assets/runbook.css \
  --toc --toc-depth=2 \
  --highlight-style=breezedark \
  --output docs/metabase-migration-runbook.html

echo "作成しました: docs/metabase-migration-runbook.html"

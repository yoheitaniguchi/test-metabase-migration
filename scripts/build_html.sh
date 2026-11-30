#!/usr/bin/env bash
# 手順書の Markdown から、説明用の HTML（1 ファイル）を作る。
# 必要なもの: pandoc 3.x
# 使い方: リポジトリの一番上で  bash scripts/build_html.sh
#   引数なし          … docs/ にある手順書（metabase-migration-runbook*.md）をすべて作り直す
#   引数に .md を指定 … その手順書だけを作り直す（例: bash scripts/build_html.sh docs/metabase-migration-runbook-appdb.md）
set -euo pipefail

cd "$(dirname "$0")/.."

if [ "$#" -eq 0 ]; then
  set -- docs/metabase-migration-runbook*.md
fi

for src in "$@"; do
  out="${src%.md}.html"
  pandoc "$src" \
    --from markdown \
    --to html5 \
    --standalone \
    --embed-resources \
    --template docs/assets/template.html \
    --css docs/assets/runbook.css \
    --toc --toc-depth=2 \
    --highlight-style=breezedark \
    --output "$out"
  echo "作成しました: $out"
done

#!/usr/bin/env bash
# 手順書の Markdown から、説明用の HTML（1 ファイル）を作る。
# 必要なもの: pandoc 3.x
# 使い方:
#   bash scripts/build_html.sh            … docs/ にある手順書（metabase-migration-runbook*.md）をすべて作り直す
#   bash scripts/build_html.sh <file.md>  … 指定した手順書だけを作り直す（どこから実行してもよい）
#     例: bash scripts/build_html.sh docs/metabase-migration-runbook-appdb.md
set -euo pipefail

# 引数のパスは、実行した場所を基準にして、先に絶対パスにしておく
srcs=()
for arg in "$@"; do
  case "$arg" in
    *.md) ;;
    *) echo "Markdown（.md）のファイルを指定してください: $arg" >&2; exit 1 ;;
  esac
  if [ ! -f "$arg" ]; then
    echo "ファイルが見つかりません: $arg" >&2
    exit 1
  fi
  srcs+=("$(cd "$(dirname "$arg")" && pwd)/$(basename "$arg")")
done

cd "$(dirname "$0")/.."

if [ "${#srcs[@]}" -eq 0 ]; then
  shopt -s nullglob
  srcs=(docs/metabase-migration-runbook*.md)
  shopt -u nullglob
  if [ "${#srcs[@]}" -eq 0 ]; then
    echo "docs/ に手順書（metabase-migration-runbook*.md）がありません" >&2
    exit 1
  fi
fi

for src in "${srcs[@]}"; do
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

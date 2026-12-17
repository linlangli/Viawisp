#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
[[ $(uname -s) == Darwin || $(uname -s) == Linux ]] || { echo '需要 macOS 或 Linux。' >&2; exit 1; }
for cmd in ruby node npm; do
  command -v "$cmd" >/dev/null || { echo "请先安装 $cmd。" >&2; exit 1; }
done
node -e 'process.exit(parseInt(process.versions.node) >= 20 ? 0 : 1)' || { echo '需要 Node.js 20+。' >&2; exit 1; }
cli="$(npm prefix -g)/bin/viawisp"
if [[ -e "$cli" || -L "$cli" ]] && [[ ! "$cli" -ef ./bin/viawisp ]]; then
  echo "已有其他安装：$cli。请先检查安装来源。" >&2
  exit 1
fi
npm ci --ignore-scripts --no-fund --no-audit
npm install --global --ignore-scripts --no-fund --no-audit .
exec "$cli" setup "$@"

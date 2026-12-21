#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
unset VIAWISP_SETUP_SSH VIAWISP_SETUP_LOCAL VIAWISP_SETUP_ASK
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
if [[ -t 1 && ${TERM:-} != dumb ]]; then
  printf '  正在安装 Viawisp…\n'
fi
npm ci --ignore-scripts --no-fund --no-audit --no-progress --loglevel=error >/dev/null
if command -v go >/dev/null; then
  sh router/build.sh || echo '软路由采集程序未能编译。请检查 Go 依赖后运行 npm run build:router。' >&2
else
  echo '源码版未检测到 Go。使用软路由常驻功能前请安装 Go 1.23+ 并运行 npm run build:router。' >&2
fi
npm install --global --ignore-scripts --no-fund --no-audit --no-progress --loglevel=error . >/dev/null
if [[ -t 1 && ${TERM:-} != dumb ]]; then
  printf '\033[1A\r\033[2K'
fi
[[ "$cli" -ef ./bin/viawisp ]] || { echo '请检查 npm 全局安装路径，当前命令没有指向这份源码。' >&2; exit 1; }
printf '  ✓ 本地插件已安装  %s\n' "$("$cli" --version)"
exec "$cli" setup "$@"

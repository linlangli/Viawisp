#!/bin/sh
# Package from this checkout, install into a private prefix, and exercise the
# shipped CLI and server together. The container has loopback only.
set -eu
cd "$(dirname "$0")/.."
root=$(mktemp -d)
image=viawisp-admission-$(basename "$root" | tr '[:upper:]' '[:lower:]')
trap 'docker image rm "$image" >/dev/null 2>&1 || true; rm -rf "$root"' EXIT
archive=$(npm pack --ignore-scripts --silent --pack-destination "$root")
npm install --global --prefix "$root/npm" --prefer-offline --ignore-scripts --no-fund --no-audit "$root/$archive"
package="$root/npm/lib/node_modules/viawisp"
cp test/admission-installed.mjs "$package/"
(
  cd "$package"
  node --input-type=module - "$root/server" <<'JS'
import {bundle} from './agent/servers.mjs'
import {mkdirSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
for(const [name,body] of Object.entries(bundle())){
  const path=join(process.argv[2],name)
  mkdirSync(dirname(path),{recursive:true})
  writeFileSync(path,body)
}
JS
)
# Use only the same files the installed plugin would send during an upgrade.
# The final COPY adds a Node runtime for the isolated test client.
{
  cat "$root/server/server/compose/Dockerfile"
  echo
  echo 'COPY --from=node:22-bookworm-slim /usr/local/bin/node /usr/local/bin/node'
} | docker build -t "$image" -f - "$root/server"
docker run --rm --network none --read-only --tmpfs /tmp:rw,exec,mode=1777 \
  -v "$package:/opt/installed:ro" -v "$PWD/test:/app/test:ro" \
  -e MIHOMO_CORE=/usr/local/bin/mihomo -e VIAWISP_TEST_INSTALL=/opt/installed \
  "$image" python /app/test/control_test.py

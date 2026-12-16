#!/usr/bin/env bash
# Runs as the deployment user from a new, private staging directory.
set -euo pipefail
umask 022
input=$PWD/.deploy-input
helper=/usr/local/sbin/mihomo-pilot-env
pending=0
sha=${1:?missing commit}
[[ $sha =~ ^[0-9a-f]{40}$ ]]
root=/opt/mihomo-pilot
current=$root/current
exec 9>"$root/.deploy.lock"
flock -w 60 9
if [[ -e $current && ! -L $current ]]; then
  echo "Refusing to replace a non-symlink installation" >&2
  exit 1
fi
previous=$(readlink -f "$current" 2>/dev/null || true)
if [[ ! -L $current ]]; then previous=; fi
systemctl is-active --quiet mihomo-pilot-subscriptions.service
for name in control worker; do
  systemctl cat "mihomo-pilot-$name.service" | grep -F '/opt/mihomo-pilot/current/' >/dev/null
done
mkdir -p "$root/releases"
release=$(mktemp -d "$root/releases/$sha.XXXXXXXX")
chmod 755 "$release"
link=$root/.current.$$
switch() {
  ln -s "$1" "$link"
  mv -Tf "$link" "$current"
}
restart() {
  sudo -n systemctl restart mihomo-pilot-subscriptions.service mihomo-pilot-control.service mihomo-pilot-worker.service
}
healthy() {
  local status
  systemctl is-active --quiet mihomo-pilot-subscriptions.service || return 1
  systemctl is-active --quiet mihomo-pilot-worker.service || return 1
  systemctl is-active --quiet mihomo-pilot-control.service || return 1
  # The private health endpoint must reject anonymous requests.
  status=$(curl -q --noproxy '*' -s --max-time 2 -o /dev/null -w '%{http_code}' \
    http://127.0.0.1:8766/api/v2/health) || return 1
  [[ $status == 401 ]] || return 1
  python3 -I - "$input" <<'PYTHON'
import http.client, json, sys
keys = json.load(open(sys.argv[1]))
def check(port, path, key, expected):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
    try:
        conn.request("GET", path, headers={"Authorization": "Bearer " + keys[key]})
        if conn.getresponse().status != expected:
            sys.exit(1)
    finally:
        conn.close()
try:
    check(8765, "/api/v1/subscriptions", "PILOT_SUBSCRIPTION_ADMIN_KEY", 200)
    check(8766, "/api/v2/sources", "PILOT_SUBSCRIPTION_ADMIN_KEY", 200)
    check(8766, "/api/v2/health", "PILOT_OPERATOR_KEY", 200)
    check(8766, "/api/v2/sources", "PILOT_OPERATOR_KEY", 403)
except Exception:
    sys.exit(1)
PYTHON
}
cleanup() {
  local code=$?
  trap - EXIT
  set +e
  rm -f -- "$link"
  if (( code != 0 )); then
    if (( pending )); then
      sudo -n "$helper" rollback || echo 'Environment rollback needs operator attention' >&2
    fi
    if [[ $(readlink "$current") == "$release" ]]; then
      if [[ -n $previous ]]; then
        echo 'Activation failed. Restoring the previous release.' >&2
        switch "$previous" && restart || echo 'Rollback needs operator attention' >&2
      else
        sudo -n systemctl stop mihomo-pilot-control.service mihomo-pilot-worker.service
        rm -f -- "$current"
        sudo -n systemctl restart mihomo-pilot-subscriptions.service
      fi
    fi
    if [[ $(readlink "$current") != "$release" ]]; then rm -rf -- "$release"; fi
  fi
  exit "$code"
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
cp -R bin lib templates server package.json "$release/"
chmod -R a+rX "$release"
cd "$release"
python=python3
if [[ -x $root/runtime/bin/python3 ]]; then python=$root/runtime/bin/python3; fi
"$python" -m venv .venv
.venv/bin/python -m pip install --disable-pip-version-check -r server/requirements.txt
.venv/bin/python -m pip check
(cd server && ../.venv/bin/python -B -c 'import control, worker, uvicorn')
ruby bin/mihomo-pilot --version
sudo -n "$helper" apply < "$input"
pending=1
switch "$release"
restart
for attempt in {1..20}; do
  if healthy; then
    sleep 3
    if healthy; then
      sudo -n "$helper" commit
      pending=0
      echo "Active release: $sha"
      exit 0
    fi
  fi
  sleep 1
done
echo 'Control or worker health check failed' >&2
exit 1

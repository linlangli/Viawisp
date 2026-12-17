#!/bin/sh
# Runs over authenticated SSH, before Python is available.
set -eu
export LC_ALL=C
os=unknown
codename=unknown
if [ -r /etc/os-release ]; then
  . /etc/os-release
  os=${ID:-unknown}
  codename=${VERSION_CODENAME:-unknown}
fi
has() { command -v "$1" >/dev/null 2>&1; }
flag() { if "$@" >/dev/null 2>&1; then printf true; else printf false; fi; }
inspect() {
  printf 'os=%s\narch=%s\n' "$os" "$(uname -m)"
  printf 'root=%s\n' "$(flag test "$(id -u)" = 0)"
  printf 'python=%s\ndocker=%s\n' "$(flag has python3)" "$(flag has docker)"
  printf 'daemon=%s\ncompose=%s\n' "$(flag docker info)" "$(flag docker compose version)"
  printf 'nginx=%s\ncaddy=%s\n' "$(flag systemctl is-active nginx)" "$(flag systemctl is-active caddy)"
  printf 'ufw=%s\n' "$(flag sh -c 'ufw status | grep -q "^Status: active"')"
  for port in 80 443; do
    hex=$(printf '%04X' "$port")
    printf 'listening_%s=%s\n' "$port" "$(flag awk -v p=":$hex" '$4=="0A" && index($2,p) {ok=1} END{exit !ok}' /proc/net/tcp /proc/net/tcp6)"
  done
  printf 'memory_kib=%s\n' "$(awk '/MemTotal:/{print $2}' /proc/meminfo)"
  printf 'disk_kib=%s\n' "$(df -Pk "$HOME" | awk 'END{print $4}')"
}
case "$1" in
  inspect) inspect; exit ;;
  prepare) ;;
  *) exit 2 ;;
esac
[ "$(id -u)" = 0 ]
case "$os" in ubuntu|debian) ;; *) exit 3 ;; esac
case "$codename" in unknown|*[!a-z0-9]*) exit 3 ;; esac
case "$(uname -m)" in x86_64|aarch64) ;; *) exit 3 ;; esac
export DEBIAN_FRONTEND=noninteractive
prepare() {
  if ! has python3; then
    apt-get update
    apt-get install -y --no-remove python3
  fi
  if has docker; then
    # Respect existing installations and Docker contexts.
    docker info && docker compose version || return 1
    return
  fi
  for tool in containerd podman dockerd; do ! has "$tool" || return 1; done
  [ ! -d /var/lib/docker ] || return 1
  apt-get update
  apt-get install -y --no-remove ca-certificates curl
  if ! grep -qs 'download.docker.com/linux/' /etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; then
    install -d -m 0755 /etc/apt/keyrings
    key=/etc/apt/keyrings/viawisp-docker.asc
    repo=/etc/apt/sources.list.d/viawisp-docker.list
    [ ! -e "$repo" ] && [ ! -e "$key" ] || return 1
    tmp=$(mktemp -d)
    trap 'rm -f "$tmp/key" "$tmp/repo"; rmdir "$tmp"' EXIT
    curl --proto '=https' --proto-redir '=https' -fsSL "https://download.docker.com/linux/$os/gpg" -o "$tmp/key"
    printf 'deb [arch=%s signed-by=%s] https://download.docker.com/linux/%s %s stable\n' "$(dpkg --print-architecture)" "$key" "$os" "$codename" > "$tmp/repo"
    install -m 0644 "$tmp/key" "$key"
    install -m 0644 "$tmp/repo" "$repo"
  fi
  apt-get update
  apt-get install -y --no-remove docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  systemctl enable --now docker
  docker info
  docker compose version
}
prepare >/dev/null
inspect

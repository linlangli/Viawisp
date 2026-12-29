#!/bin/sh
# Run only through the SSH adapter. No downloaded code or user-supplied script fragments.
set -eu
umask 077
dir=/etc/viawisp-collector
init=/etc/init.d/viawisp-collector
enabled=/etc/rc.d/S99viawisp-collector
stop=/etc/rc.d/K10viawisp-collector
exists() { [ -e "$1" ] || [ -L "$1" ]; }
owned() {
    [ -d "$dir" ] && [ ! -L "$dir" ] && [ -f "$dir/owner" ] && [ ! -L "$dir/owner" ] &&
        [ -f "$init" ] && [ ! -L "$init" ] &&
        [ "$(sha256sum "$init" | awk '{print $1}')" = '__INIT_HASH__' ]
}
clean() {
    ! exists "$dir" && ! exists "$init" && ! exists "$enabled" && ! exists "$stop"
}
running() { "$init" running >/dev/null 2>&1; }
supported() {
    [ "$(id -u)" = 0 ] && [ -f /etc/openwrt_release ] && [ -x /sbin/procd ] &&
        [ -x /etc/rc.common ] && [ -w /etc ] && [ -w /etc/init.d ] &&
        command -v sha256sum >/dev/null && command -v uci >/dev/null
}
remove() {
    if clean; then return 0; fi
    owned && [ "$(cat "$dir/owner")" = "$owner" ] || return 1
    ! exists "$dir/routing.json" && ! exists "$dir/previous" && ! exists "$dir/staging" || return 1
    "$init" disable >/dev/null 2>&1 || return 1
    "$init" stop >/dev/null 2>&1 || return 1
    for count in 1 2 3 4 5 6; do
        running || break
        sleep 1
    done
    if running || exists "$enabled" || exists "$stop"; then return 1; fi
    rm -f "$init" "$dir/collector" "$dir/config.json" "$dir/owner" || return 1
    rmdir "$dir" && clean
}

unchanged_policy() {
    if [ "$marker" = - ]; then
        ! exists "$dir/routing.json"
    else
        [ -f "$dir/routing.json" ] && [ ! -L "$dir/routing.json" ] &&
            [ "$(sha256sum "$dir/routing.json" | awk '{print $1}')" = "$marker" ]
    fi
}

case "$1" in
source-check)
    IFS= read -r owner
    owned && [ "$(cat "$dir/owner")" = "$owner" ] && running || exit 1
    command -v curl >/dev/null || exit 1
    # The remaining stdin is a validated in-memory curl config. Never log,
    # store, follow redirects or expose the URL in the process list.
    curl -q --config - --silent --noproxy '*' --globoff --proto '=https' \
        --max-time 12 --max-filesize 20971520 --header 'Accept-Encoding: identity' \
        --output /dev/null --write-out '%{http_code}'
    ;;
upgrade)
    IFS= read -r owner
    IFS= read -r previous
    IFS= read -r expected
    IFS= read -r marker
    owned && [ "$(cat "$dir/owner")" = "$owner" ] && running || exit 1
    [ -f "$dir/collector" ] && [ ! -L "$dir/collector" ] || exit 1
    [ "$(sha256sum "$dir/collector" | awk '{print $1}')" = "$previous" ] || exit 1
    unchanged_policy && ! exists "$dir/previous" || exit 1
    mkdir "$dir/staging"
    changed=no
    rollback_upgrade() {
        if [ "$changed" = yes ]; then
            "$init" stop >/dev/null 2>&1 || :
            mv -f "$dir/previous" "$dir/collector" || return 1
            "$init" start >/dev/null 2>&1 || :
        fi
        rm -f "$dir/staging/collector"
        rmdir "$dir/staging" || :
    }
    trap rollback_upgrade EXIT
    trap 'exit 1' HUP INT TERM
    cat >"$dir/staging/collector"
    [ "$(sha256sum "$dir/staging/collector" | awk '{print $1}')" = "$expected" ]
    chmod 700 "$dir/staging/collector"
    unchanged_policy || exit 1
    ln "$dir/collector" "$dir/previous"
    changed=yes
    "$init" stop >/dev/null
    mv -f "$dir/staging/collector" "$dir/collector"
    "$init" start >/dev/null
    sleep 1
    "$init" enabled >/dev/null
    running
    rmdir "$dir/staging"
    trap - EXIT HUP INT TERM
    echo started
    ;;
commit-upgrade|undo-upgrade)
    IFS= read -r owner
    IFS= read -r previous
    IFS= read -r expected
    IFS= read -r marker
    owned && [ "$(cat "$dir/owner")" = "$owner" ] || exit 1
    unchanged_policy && ! exists "$dir/staging" || exit 1
    [ -f "$dir/previous" ] && [ ! -L "$dir/previous" ] && [ ! -L "$dir/collector" ] || exit 1
    [ "$(sha256sum "$dir/previous" | awk '{print $1}')" = "$previous" ] || exit 1
    [ "$(sha256sum "$dir/collector" | awk '{print $1}')" = "$expected" ] || exit 1
    if [ "$1" = undo-upgrade ]; then
        "$init" stop >/dev/null 2>&1 || :
        mv -f "$dir/previous" "$dir/collector"
        "$init" start >/dev/null
        sleep 1
        running
        echo restored
    else
        running
        # Leave the marker in place until validation so rollback needs no migration.
        if [ "$marker" != - ]; then
            unchanged_policy || exit 1
            rm "$dir/routing.json"
        fi
        rm "$dir/previous"
        echo verified
    fi
    ;;
policy|recover)
    ! exists "$dir/staging" && ! exists "$dir/previous" || exit 1
    IFS= read -r owner
    IFS= read -r expected
    owned && [ "$(cat "$dir/owner")" = "$owner" ] && running || exit 1
    [ -f "$dir/collector" ] && [ ! -L "$dir/collector" ] || exit 1
    [ "$(sha256sum "$dir/collector" | awk '{print $1}')" = "$expected" ] || exit 1
    if [ "$1" = recover ]; then
        # Never invoke an unknown collector build. Use this package's restricted
        # recovery implementation in RAM, with the same on-device policy lock.
        IFS= read -r helper
        IFS= read -r request
        tmp=$(mktemp -d /tmp/viawisp-recovery.XXXXXXXX)
        cleanup_recovery() {
            if [ -f "$tmp/helper" ]; then rm "$tmp/helper"; fi
            rmdir "$tmp"
        }
        trap cleanup_recovery EXIT
        trap 'exit 1' HUP INT TERM
        cat >"$tmp/helper"
        [ "$(sha256sum "$tmp/helper" | awk '{print $1}')" = "$helper" ] || exit 1
        chmod 700 "$tmp/helper"
        ! exists "$dir/staging" && ! exists "$dir/previous" || exit 1
        owned && [ "$(cat "$dir/owner")" = "$owner" ] && running || exit 1
        [ -f "$dir/collector" ] && [ ! -L "$dir/collector" ] || exit 1
        [ "$(sha256sum "$dir/collector" | awk '{print $1}')" = "$expected" ] || exit 1
        printf '%s\n' "$request" | "$tmp/helper" recover
        exit
    fi
    exec "$dir/collector" policy
    ;;
resources)
    IFS= read -r owner
    owned && [ "$(cat "$dir/owner")" = "$owner" ] && running || exit 1
    # Only expose numeric counters for our own running executable, never a command line.
    for pid in $(pidof collector 2>/dev/null); do
        case "$pid" in *[!0-9]*|'') continue ;; esac
        proc=/proc/$pid
        [ "$(readlink "$proc/exe")" = "$dir/collector" ] || continue
        checksum=$(sha256sum "$proc/exe" | awk '{print $1}')
        mem=$(awk '/^VmRSS:/{rss=$2} /^VmHWM:/{peak=$2} END {print rss,peak}' "$proc/status")
        free=$(awk '/^MemAvailable:/{print $2}' /proc/meminfo)
        usage=$(awk '{printf "%.0f %.0f", $22, $14+$15}' "$proc/stat")
        ticks=$(awk '/^cpu /{printf "%.0f", $2+$3+$4+$5+$6+$7+$8+$9; exit}' /proc/stat)
        [ "$(readlink "$proc/exe")" = "$dir/collector" ] || exit 1
        storage=$(df -k "$dir" | awk 'END {print $(NF-2)}')
        echo "$(uname -m) $checksum $pid $mem $free $usage $ticks $storage"
        exit 0
    done
    exit 1
    ;;
link-check)
    IFS= read -r owner
    IFS= read -r origin
    owned && [ "$(cat "$dir/owner")" = "$owner" ] && running || exit 1
    command -v curl >/dev/null || { echo "unsupported 000 unknown"; exit 0; }
    check() {
        rc=0
        report=$(curl -q "$@" --noproxy '*' --proto '=https' --connect-timeout 5 --max-time 8 -s -o /dev/null -w '%{http_code} %{time_namelookup} %{time_connect} %{time_appconnect} %{remote_ip}' "$origin/.well-known/viawisp" 2>/dev/null) || rc=$?
        set -f
        set -- $report
        code=${1:-000}
        case "$rc" in
            0) if [ "$code" = 200 ]; then stage=ok; else stage=http; fi ;;
            6) stage=dns ;;
            7) stage=connect ;;
            28) stage=$(echo "${2:-0} ${3:-0} ${4:-0}" | awk '{print ($1==0?"dns_timeout":$2==0?"connect_timeout":$3==0?"tls_timeout":"http_timeout")}') ;;
            35|51|60|77|90) stage=tls ;;
            *) stage=transport ;;
        esac
        case "${5:-}" in
            198.18.*|198.19.*) addr=benchmark ;;
            *:*) addr=ipv6 ;;
            *.*) addr=ipv4 ;;
            *) addr=unknown ;;
        esac
        echo "$stage $code $addr"
    }
    check
    if [ "$stage" != ok ]; then check -4; fi
    ;;
probe)
    supported || { echo unsupported; exit 0; }
    if clean; then
        arch=$(uname -m)
        free=$(df -k /etc | awk 'END {print $(NF-2)}')
        echo "empty $arch $free"
    elif owned; then
        state=stopped
        if running && "$init" enabled >/dev/null 2>&1; then state=running; fi
        if exists "$dir/routing.json"; then state="$state-policy"; fi
        echo "$state $(cat "$dir/owner")"
    else
        echo conflict
    fi
    ;;
install)
    supported && clean || exit 1
    IFS= read -r owner
    IFS= read -r expected
    IFS= read -r config
    mkdir "$dir"
    installed=no
    rollback() {
        if [ "$installed" = yes ]; then
            remove || :
        else
            rm -f "$dir/collector" "$dir/config.json" "$dir/owner" "$dir/init"
            rmdir "$dir" || :
        fi
    }
    trap rollback EXIT
    trap 'exit 1' HUP INT TERM
    printf '%s\n' "$owner" >"$dir/owner"
    printf '%s\n' "$config" >"$dir/config.json"
    cat >"$dir/collector"
    [ "$(sha256sum "$dir/collector" | awk '{print $1}')" = "$expected" ]
    chmod 700 "$dir/collector"
    cat >"$dir/init" <<'VIAWISP_INIT'
__INIT_SCRIPT__
VIAWISP_INIT
    chmod 755 "$dir/init"
    ln "$dir/init" "$init"
    installed=yes
    rm "$dir/init"
    "$init" enable >/dev/null
    "$init" start >/dev/null
    sleep 1
    "$init" enabled >/dev/null
    running
    trap - EXIT HUP INT TERM
    echo started
    ;;
remove)
    IFS= read -r owner
    remove || exit 1
    echo removed
    ;;
*) exit 1 ;;
esac

#!/bin/sh
# Run at package build time. End users do not need a Go toolchain.
set -eu
cd "$(dirname "$0")"
export CGO_ENABLED=0 GOOS=linux
mkdir -p bin
for arch in arm64 amd64; do
    GOARCH="$arch" go build -mod=readonly -buildvcs=false -trimpath -ldflags='-s -w' -o "bin/linux-$arch" .
done
yaml=$(go list -mod=readonly -f '{{.Dir}}' go.yaml.in/yaml/v3)
license="$(go env GOROOT)/LICENSE"
[ -f "$license" ] || license="$(go env GOROOT)/../LICENSE"
cat "$license" "$yaml/LICENSE" "$yaml/NOTICE" >bin/NOTICES

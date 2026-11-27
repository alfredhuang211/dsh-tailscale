#!/bin/sh
# 交叉编译全部随包发布的 sidecar 二进制。
#
# 产物命名必须与 lib/sidecar.js 的 sidecarPath() 一致：
#   dsh-tsnet-helper-<GOOS 归一化>-<node 的 process.arch>[@.exe]
# 其中 node 的 x64 对应 Go 的 amd64，所以文件名用 x64 而不是 amd64。
#
# 用法： sh sidecar/build-all.sh
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
out="$here/../bin"
mkdir -p "$out"

# 纯静态：不依赖目标机的 C 运行库，也避免 Windows 上要装 VC++ 运行时。
export CGO_ENABLED=0
export GOFLAGS=-mod=mod

# build <GOOS> <GOARCH> <node 的 arch 写法> [后缀]
build() {
  goos=$1
  goarch=$2
  nodearch=$3
  suffix=${4:-}
  name="dsh-tsnet-helper-${goos}-${nodearch}${suffix}"
  printf '  %-40s ' "$name"
  ( cd "$here" && GOOS=$goos GOARCH=$goarch go build -trimpath -ldflags '-s -w' -o "$out/$name" . )
  printf 'ok  %s\n' "$(du -h "$out/$name" | cut -f1)"
}

echo "building sidecar binaries into $out"
# node 的 process.arch 是 x64 / arm64，文件名跟随 node 的写法。
build darwin  amd64 x64
build darwin  arm64 arm64
build windows amd64 x64 .exe
echo done

#!/bin/sh
# 产出一个可安装的发布包，并在临时目录里验证它真的能装、能跑。
#
#   sh scripts/release.sh            # 打包 + 验证
#   sh scripts/release.sh --no-test  # 只打包
#
# 验证是必须的：npm pack 成功只证明 tarball 生成了，不证明它装得上、
# 也不证明里面的 sidecar 二进制还带着可执行位。
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
root=$(CDPATH= cd -- "$here/.." && pwd)
cd "$root"

rm -f ./*.tgz
tgz=$(npm pack --silent | tail -1)
printf 'packed %s (%s)\n' "$tgz" "$(du -h "$tgz" | cut -f1)"

if [ "${1:-}" = "--no-test" ]; then
  exit 0
fi

# 从零装一遍：这是用户实际经历的路径。
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT INT TERM
cd "$tmp"
npm init -y >/dev/null 2>&1
npm install --no-audit --no-fund "$root/$tgz" >/dev/null 2>&1
pkg="$tmp/node_modules/@alfredhuang211/dsh-tailscale"

printf 'installed into %s\n' "$pkg"

# 1) 三个平台的二进制都在，且保留可执行位（npm 打包会丢 mode）。
missing=0
for f in dsh-tsnet-helper-darwin-arm64 dsh-tsnet-helper-darwin-x64 dsh-tsnet-helper-windows-x64.exe; do
  if [ ! -f "$pkg/bin/$f" ]; then
    printf '  MISSING %s\n' "$f"
    missing=1
  fi
done
[ "$missing" = 0 ] && echo "  binaries present"
case "$(uname -s)" in
  Darwin)
    for f in dsh-tsnet-helper-darwin-arm64 dsh-tsnet-helper-darwin-x64; do
      [ -x "$pkg/bin/$f" ] || { echo "  NOT EXECUTABLE $f"; missing=1; }
    done
    ;;
esac

# 2) 插件入口可加载、sidecar 路径可解析。
node -e "
  Promise.all([
    import('$pkg/lib/index.js'),
    import('$pkg/lib/sidecar.js'),
  ]).then(([mod, sc]) => {
    for (const key of ['apply', 'inject', 'name', 'Config']) {
      if (mod[key] === undefined) throw new Error('missing export ' + key)
    }
    const p = sc.sidecarPath()
    if (!require('node:fs').existsSync(p)) throw new Error('sidecar not resolvable: ' + p)
    console.log('  plugin loads, sidecar resolves to', p.split('/').pop())
  }).catch(e => { console.error('  FAIL', e.message); process.exit(1) })
"

echo "ok"

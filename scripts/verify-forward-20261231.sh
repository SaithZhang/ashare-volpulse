#!/bin/bash
# 只接受已有的一致快照。两次运行分别从 Git 对象导出源码，不切换工作树。
set -euo pipefail
umask 077
set -C
[[ $# -le 2 ]] || exit 2
cd "$(dirname "$0")/.."
snapshot="${1:?请指定隔离目录中通过 SQLite backup 生成的 s.db}"
[[ "$snapshot" = /*/s.db && -f "$snapshot" && ! -L "$snapshot" ]] || exit 2
private_home=$(cd "$(dirname "$snapshot")" && pwd -P)
temp_base=$(cd "${TMPDIR:-/tmp}" && pwd -P)
[[ "$private_home" = "$temp_base"/* || "$private_home" = /private/tmp/* ]] || exit 2
base=$(git rev-parse --verify --end-of-options 'f056f295af4cda01380cef0481c95fe1677b96cf^{commit}')
target=$(git rev-parse --verify --end-of-options "${2-daed408bff4a401f4cb93d3e9fcbbee2e6d1b9dc}^{commit}")
root=$(mktemp -d "${TMPDIR:-/tmp}/volpulse-20261231.XXXXXXXX")
printf '本地证据目录 %s\n' "$root"
deps=$(cd node_modules && pwd -P)
for version in old fixed; do
  revision="$base"
  require_fix=0
  if [[ "$version" == fixed ]]; then
    revision="$target"
    require_fix=1
  fi
  work="$root/$version"
  mkdir -p "$work/tests/replay" "$work/home"
  git archive "$revision" src package.json vitest.config.mts tsconfig.node.json electron.vite.config.ts | tar -x -C "$work"
  cp tests/replay/forwardEvidence.test.ts "$work/tests/replay/"
  ln -s "$deps" "$work/node_modules"
  # 两轮顺序只读，使用同一快照。
  (
    cd "$work"
    export HOME="$work/home" VP_AUDIT="$private_home" VP_REQUIRE_FIX="$require_fix" VP_AUDIT_OUTPUT="$work"
    printf '%s\n' "$revision" > revision.txt
    node_modules/.bin/tsc --noEmit -p tsconfig.node.json
    node_modules/.bin/vitest run tests/replay/forwardEvidence.test.ts
  )
done

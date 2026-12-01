#!/usr/bin/env bash
# 決定要不要發行:release=true|false 與 latest=true|false 印到 stdout(CI 轉進 $GITHUB_OUTPUT)。
# 用法:release-decision.sh <event> <ref> <目前版本> <上一版版本>
# 只有 master 與 release/* 能發行,其他 ref 失敗;只有 master 的 Release 標為最新。
set -euo pipefail

event="$1"
ref="$2"
current="$3"
previous="$4"

case "$ref" in
  refs/heads/master)
    latest=true
    ;;
  refs/heads/release/?*)
    latest=false
    ;;
  *)
    echo "$ref 不能發行:只有 master 與 release/* 可以" >&2
    exit 1
    ;;
esac

if [ "$event" = "workflow_dispatch" ] || [ "$current" != "$previous" ]; then
  echo "release=true"
  echo "latest=$latest"
else
  echo "release=false"
  echo "latest=false"
fi

#!/usr/bin/env bash
# 判斷這次 push 的內容是否已由 PR 的完整 CI 驗證過;是的話 ci.yml 略過重跑。
# 用法:scripts/verified-tree.sh(checkout 之後執行;需要 env GH_TOKEN,權限 contents: read、actions: read)
# 輸出:verified=true 或 verified=false 寫進 $GITHUB_OUTPUT。
#
# true 的條件(全部成立):
#   1. 由 push 觸發,且 checkout 的是觸發這次執行的 commit。
#   2. 它是合併 commit(剛好兩個 parent);直接 push 的一般 commit 一律跑完整驗證。
#      (在本機合併已通過 CI 的 PR 再 push,tree 相同時等同在 GitHub 合併。)
#   3. 有一次 ci.yml 的 pull_request 執行整體成功,head 是第二個 parent,且測的 tree 與這個 commit 相同。
#
# 第 3 點不能只比對 PR head 的 tree:pull_request 測的是 GitHub 當下試合併的結果,與 head 本身可能不同。
# 所以 ci.yml 在 PR 測完後上傳名為 ci-tree-<tree sha> 的 artifact,這裡以它為準。
# 查不到、API 失敗或任何不確定都是 false 且結束碼 0:判斷不了就照常跑完整驗證,所以這裡不用 set -e。
set -uo pipefail

finish() { # <true|false> <理由>
  echo "已由 PR 的 CI 驗證:$1($2)"
  echo "verified=$1" >> "$GITHUB_OUTPUT"
  exit 0
}

api() { # <repo 底下的路徑>;token 走 stdin,不出現在程序列表
  printf 'Authorization: Bearer %s\n' "$GH_TOKEN" |
    curl -fsS --max-time 20 -H @- "$GITHUB_API_URL/repos/$GITHUB_REPOSITORY/$1"
}

[ "${GITHUB_EVENT_NAME:-}" = push ] || finish false "不是 push 觸發"
[ -n "${GH_TOKEN:-}" ] || finish false "沒有 GH_TOKEN"

commit="$(git rev-parse --verify HEAD)" || finish false "讀不到 commit"
[ "$commit" = "${GITHUB_SHA:-}" ] || finish false "checkout 的不是觸發這次執行的 commit"
tree="$(git rev-parse --verify 'HEAD^{tree}')" || finish false "讀不到 tree"
# 讀原始 commit 物件:深度 1 的 checkout 沒有 parent 的內容,HEAD^2 會失敗。
parents="$(git cat-file commit HEAD | sed -n '/^$/q;s/^parent //p')" || finish false "讀不到 parent"
[ "$(grep -c . <<< "$parents")" -eq 2 ] || finish false "不是 PR 的合併 commit"
head="$(sed -n 2p <<< "$parents")"

artifacts="$(api "actions/artifacts?name=ci-tree-$tree&per_page=100")" || finish false "查不到 CI 紀錄"
run_ids="$(jq -r --arg name "ci-tree-$tree" --arg head "$head" \
  '.artifacts[] | select(.name == $name and .expired == false and .workflow_run.head_sha == $head) | .workflow_run.id' \
  <<< "$artifacts")" || finish false "看不懂 CI 紀錄"

for id in $run_ids; do
  run="$(api "actions/runs/$id")" || continue
  if jq -e --arg head "$head" \
    '.status == "completed" and .conclusion == "success" and .event == "pull_request"
     and .path == ".github/workflows/ci.yml" and .head_sha == $head' <<< "$run" > /dev/null; then
    finish true "tree $tree,CI run $id"
  fi
done
finish false "沒有通過完整 CI 且 tree 相同的 PR 執行"

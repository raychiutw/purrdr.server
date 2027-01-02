// verified-tree.sh 的行為測試:只有「PR 的合併 commit,且 tree 與那個 PR 通過的完整 CI 測過的相同」才是 verified=true;
// 其餘(含 API 失敗)一律 verified=false 且結束碼 0,讓 workflow 照常跑完整驗證。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../verified-tree.sh", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "verified-tree-"));
after(() => rmSync(work, { recursive: true, force: true }));

const identity = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test", GIT_CONFIG_GLOBAL: "/dev/null" };
const repo = join(work, "repo");
function git(...args) {
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, ...identity } });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

// master: base → (merge);pr: base → change
mkdirSync(repo);
git("init", "-q", "-b", "master");
writeFileSync(join(repo, "a.txt"), "base");
git("add", "-A");
git("commit", "-q", "-m", "base");
const base = git("rev-parse", "HEAD");
git("checkout", "-q", "-b", "pr");
writeFileSync(join(repo, "a.txt"), "change");
git("commit", "-q", "-am", "change");
const head = git("rev-parse", "HEAD");
git("checkout", "-q", "master");
git("merge", "-q", "--no-ff", "pr", "-m", "merge pr");
const merge = git("rev-parse", "HEAD");
const tree = git("rev-parse", "HEAD^{tree}");
const baseTree = git("rev-parse", `${base}^{tree}`);

// 假 curl:只認得預期的網址,沒準備回應就像 -f 一樣以 22 結束。
const bin = join(work, "bin");
mkdirSync(bin);
writeFileSync(
  join(bin, "curl"),
  `#!/usr/bin/env bash
grep -qx 'Authorization: Bearer token' || exit 22
url="\${!#}"
case "$url" in
  "https://api.test/repos/o/r/actions/artifacts?name="*) name="\${url#*name=}"; file="\${name%%&*}" ;;
  https://api.test/repos/o/r/actions/runs/*) file="run-\${url##*/}" ;;
  *) exit 22 ;;
esac
[ -f "$API/$file" ] || exit 22
cat "$API/$file"
`,
);
chmodSync(join(bin, "curl"), 0o755);

const artifact = (over = {}) => ({ name: `ci-tree-${tree}`, expired: false, workflow_run: { id: 7, head_sha: head }, ...over });
const run = (over = {}) => ({ status: "completed", conclusion: "success", event: "pull_request", path: ".github/workflows/ci.yml", head_sha: head, ...over });

/** 每個案例都從「全部成立」開始,只改一件事。responses 的值是字串時原樣回傳,null 表示 API 失敗。 */
function verify({ commit = merge, env = {}, artifacts = [artifact()], runs = { 7: run() }, raw = {}, cwd = repo } = {}) {
  const dir = mkdtempSync(join(work, "case-"));
  const api = join(dir, "api");
  mkdirSync(api);
  const responses = { [`ci-tree-${tree}`]: { artifacts }, ...Object.fromEntries(Object.entries(runs).map(([id, body]) => [`run-${id}`, body])), ...raw };
  for (const [name, body] of Object.entries(responses)) {
    if (body !== null) writeFileSync(join(api, name), typeof body === "string" ? body : JSON.stringify(body));
  }
  if (cwd === repo) git("checkout", "-q", "--detach", commit);
  const output = join(dir, "output");
  const result = spawnSync("bash", [script], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, API: api, GH_TOKEN: "token", GITHUB_API_URL: "https://api.test", GITHUB_REPOSITORY: "o/r", GITHUB_EVENT_NAME: "push", GITHUB_SHA: commit, GITHUB_OUTPUT: output, ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  return existsSync(output) ? readFileSync(output, "utf8") : "";
}

const YES = "verified=true\n";
const NO = "verified=false\n";

test("PR 的合併 commit,tree 已通過完整 CI:略過重跑", () => {
  assert.equal(verify(), YES);
});

test("同一個 tree 有失敗也有成功的 CI:以成功的那次為準", () => {
  const artifacts = [artifact({ workflow_run: { id: 6, head_sha: head } }), artifact()];
  assert.equal(verify({ artifacts, runs: { 6: run({ conclusion: "failure" }), 7: run() } }), YES);
});

test("淺層 checkout(actions/checkout 預設)也能判斷", () => {
  git("checkout", "-q", "master");
  const shallow = join(work, "shallow");
  git("clone", "-q", "--depth", "1", `file://${repo}`, shallow);
  assert.notEqual(spawnSync("git", ["rev-parse", "-q", "--verify", "HEAD^2"], { cwd: shallow }).status, 0);
  assert.equal(verify({ cwd: shallow }), YES);
});

test("只取兩層的 checkout(ci.yml 的 fetch-depth: 2)也能判斷", () => {
  git("checkout", "-q", "master");
  const shallow = join(work, "shallow-2");
  git("clone", "-q", "--depth", "2", `file://${repo}`, shallow);
  assert.equal(verify({ cwd: shallow }), YES);
});

test("直接 push 的一般 commit,即使 tree 測過也跑完整驗證", () => {
  assert.equal(verify({ commit: head }), NO);
});

test("合併結果與 PR 測過的內容不同(紀錄是別的 tree)", () => {
  const other = git("commit-tree", baseTree, "-p", base, "-p", head, "-m", "merge with other content");
  assert.equal(verify({ commit: other }), NO);
});

test("API 回了別的 tree 的紀錄也不採信", () => {
  assert.equal(verify({ artifacts: [artifact({ name: `ci-tree-${baseTree}` })] }), NO);
});

test("三個 parent 的合併 commit", () => {
  const octopus = git("commit-tree", tree, "-p", base, "-p", head, "-p", merge, "-m", "octopus");
  assert.equal(verify({ commit: octopus }), NO);
});

for (const [name, env] of [
  ["checkout 的不是觸發這次執行的 commit", { GITHUB_SHA: head }],
  ["手動觸發", { GITHUB_EVENT_NAME: "workflow_dispatch" }],
  ["PR 自己的 CI", { GITHUB_EVENT_NAME: "pull_request" }],
  ["沒有 token", { GH_TOKEN: "" }],
  ["token 被拒", { GH_TOKEN: "wrong" }],
]) {
  test(`${name}:跑完整驗證`, () => assert.equal(verify({ env }), NO));
}

for (const [name, artifacts] of [
  ["沒有這個 tree 的紀錄", []],
  ["紀錄已過期", [artifact({ expired: true })]],
  ["紀錄屬於別的 PR head", [artifact({ workflow_run: { id: 7, head_sha: base } })]],
]) {
  test(`${name}:跑完整驗證`, () => assert.equal(verify({ artifacts }), NO));
}

for (const [name, over] of [
  ["CI 失敗", { conclusion: "failure" }],
  ["CI 被取消", { conclusion: "cancelled" }],
  ["CI 還在跑", { status: "in_progress", conclusion: null }],
  ["CI 正在重跑,結果還是舊的", { status: "in_progress" }],
  ["不是 pull_request 的執行", { event: "push" }],
  ["不是 ci.yml", { path: ".github/workflows/other.yml" }],
  ["CI 的 head 不符", { head_sha: base }],
]) {
  test(`${name}:跑完整驗證`, () => assert.equal(verify({ runs: { 7: run(over) } }), NO));
}

for (const [name, raw] of [
  ["查紀錄的 API 失敗", { [`ci-tree-${tree}`]: null }],
  ["查 CI 結果的 API 失敗", { "run-7": null }],
  ["紀錄的回應不是 JSON", { [`ci-tree-${tree}`]: "<html>" }],
  ["CI 結果的回應不是 JSON", { "run-7": "<html>" }],
  ["紀錄的回應缺欄位", { [`ci-tree-${tree}`]: { message: "x" } }],
  ["CI 結果的回應是空的", { "run-7": "" }],
]) {
  test(`${name}:跑完整驗證`, () => assert.equal(verify({ raw }), NO));
}

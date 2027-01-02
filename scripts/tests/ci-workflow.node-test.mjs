// CI 與 stage 部署 workflow 的守門測試:PR 一定跑完整驗證,部署前的「CI 已通過」不能放寬,
// 合併後只在 tree 已驗證時略過,而且同一時間最多占用一台 runner。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// 需要 ruby:用它內建的 YAML 解析(ubuntu runner 預裝),不為測試多裝套件。YAML 1.1 會把 key `on` 讀成 true。
function load(name) {
  const source = readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), "utf8");
  const result = spawnSync("ruby", ["-ryaml", "-rjson", "-e", "STDIN.set_encoding('UTF-8'); puts JSON.generate(YAML.safe_load(STDIN.read, aliases: true))"], { input: source, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

const ci = load("ci.yml");
const deploy = load("deploy-stage.yml");
const steps = ci.jobs.backend.steps;
const keys = (object) => Object.keys(object).sort();
const UNVERIFIED = "steps.verified.outputs.verified != 'true'";

test("PR 一律觸發 CI(不分 base、不分路徑),合併後只由部署流程呼叫一次", () => {
  assert.deepEqual(ci.true, { pull_request: null, workflow_call: null });
});

test("直接 push 到 master 也會觸發部署流程裡的 CI,不分路徑", () => {
  assert.deepEqual(deploy.true, { push: { branches: ["master"] }, workflow_dispatch: null });
});

test("CI 只有一個 job,名稱不變,而且不能整個略過或容許失敗", () => {
  assert.deepEqual(Object.keys(ci.jobs), ["backend"]);
  assert.equal(ci.jobs.backend.name, "後台測試(vitest)");
  // 列出允許的 key:if、strategy、continue-on-error、defaults 之類會放寬驗證或多占 runner 的設定都擋下。
  assert.deepEqual(keys(ci.jobs.backend), ["name", "permissions", "runs-on", "steps", "timeout-minutes"]);
  assert.deepEqual(keys(ci), ["concurrency", "jobs", "name", "permissions", "true"]);
});

test("完整驗證的每一步都在,只有 tree 已驗證時略過,失敗不放行", () => {
  const full = steps.filter((step) => step.if === UNVERIFIED);
  assert.deepEqual(
    full.map((step) => step.name ?? step.uses.split("@")[0]),
    ["actions/setup-node", "安裝依賴", "版本說明", "型別檢查(含 wrangler types 是否最新)", "測試", "中繼建置產物(大小檢查)", "中繼版本守門"],
  );
  const commands = Object.fromEntries(full.map((step) => [step.name, step.run]));
  assert.equal(commands["安裝依賴"], "npm ci");
  assert.equal(
    commands["版本說明"],
    'version="$(scripts/package-version.sh)"\ngrep -qx "## $version" CHANGELOG.md || { echo "::error::CHANGELOG.md 缺少 ## $version 的版本說明"; exit 1; }\n',
  );
  assert.equal(commands["型別檢查(含 wrangler types 是否最新)"], "npm run typecheck");
  assert.equal(commands["測試"], "npm test");
  assert.equal(commands["中繼建置產物(大小檢查)"], "npm run build:relay");
  // 第一個 parent:PR 是試合併前的 base,合併後是合併前的 master。
  assert.equal(commands["中繼版本守門"], "node scripts/relay-version-guard.mjs HEAD^1");
  for (const step of full) assert.deepEqual(keys(step), step.uses ? ["if", "uses", "with"] : ["if", "name", "run"], step.name);
});

test("tree 比對只在 push 時執行,所以 PR 一定跑完整驗證", () => {
  const verified = steps.filter((step) => step.id === "verified");
  assert.equal(verified.length, 1);
  assert.deepEqual(keys(verified[0]), ["env", "id", "if", "name", "run"]);
  assert.equal(verified[0].if, "github.event_name == 'push'");
  assert.equal(verified[0].run, "scripts/verified-tree.sh");
  assert.deepEqual(verified[0].env, { GH_TOKEN: "${{ github.token }}" });
  assert.ok(steps.indexOf(verified[0]) < steps.findIndex((step) => step.if === UNVERIFIED));
});

test("沒有其他步驟,checkout 取的是觸發這次執行的內容", () => {
  assert.equal(steps.length, 11);
  assert.match(steps[0].uses, /^actions\/checkout@[0-9a-f]{40}$/);
  // 只多取一層,給中繼版本守門讀 HEAD^1;不能指定 ref 之類會換掉內容的設定。
  assert.deepEqual(keys(steps[0]), ["uses", "with"]);
  assert.deepEqual(steps[0].with, { "fetch-depth": 2 });
});

test("PR 測完後才以實際測過的 tree 為名上傳紀錄,上傳失敗不擋 PR", () => {
  const [record, upload] = steps.slice(-2);
  assert.deepEqual(keys(record), ["id", "if", "name", "run"]);
  assert.deepEqual(keys(upload), ["continue-on-error", "if", "name", "uses", "with"]);
  assert.equal(record.id, "tree");
  assert.equal(record.if, "github.event_name == 'pull_request'");
  assert.equal(record.run, `tree="$(git rev-parse 'HEAD^{tree}')"\necho "$tree" > "$RUNNER_TEMP/ci-tree.txt"\necho "sha=$tree" >> "$GITHUB_OUTPUT"\n`);
  assert.match(upload.uses, /^actions\/upload-artifact@[0-9a-f]{40}$/);
  assert.equal(upload.if, "github.event_name == 'pull_request'");
  assert.equal(upload["continue-on-error"], true);
  assert.equal(upload.with.name, "ci-tree-${{ steps.tree.outputs.sha }}");
  assert.equal(upload.with.overwrite, true);
});

test("部署一定等 CI 成功,沒有例外條件,也不平行", () => {
  assert.deepEqual(Object.keys(deploy.jobs), ["ci", "deploy"]);
  assert.equal(deploy.jobs.ci.uses, "./.github/workflows/ci.yml");
  assert.deepEqual(keys(deploy.jobs.ci), ["name", "permissions", "uses"]);
  assert.equal(deploy.jobs.deploy.needs, "ci");
  assert.deepEqual(keys(deploy.jobs.deploy), ["environment", "name", "needs", "runs-on", "steps", "timeout-minutes"]);
});

test("比對只需要讀取權限,呼叫端也要給,否則 workflow 無法啟動", () => {
  const readOnly = { contents: "read", actions: "read" };
  assert.deepEqual(ci.jobs.backend.permissions, readOnly);
  assert.deepEqual(deploy.jobs.ci.permissions, readOnly);
  assert.deepEqual(deploy.permissions, { contents: "read" });
});

// workflow 直接執行腳本,不經 bash;看 git 記錄的模式,不看本機檔案系統。
test("verified-tree.sh 在 git 裡有執行權限", () => {
  const result = spawnSync("git", ["ls-files", "--stage", "--", "verified-tree.sh"], { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8" });
  assert.match(result.stdout, /^100755 /);
});

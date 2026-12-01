// release-decision.sh 的行為測試(node:test);不放在 vitest 是因為 Workers 測試環境不能啟動子行程。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const script = fileURLToPath(new URL("../release-decision.sh", import.meta.url));

// release.yml 直接執行這兩支腳本,不經 bash;少了執行權限會以 Permission denied 失敗(exit 126)。
// 看 git 記錄的模式,不看本機檔案系統(Windows 沒有執行權限)。
for (const name of ["release-decision.sh", "package-version.sh"]) {
  test(`${name} 在 git 裡有執行權限`, () => {
    const result = spawnSync("git", ["ls-files", "--stage", "--", name], { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8" });
    assert.match(result.stdout, /^100755 /);
  });
}

function decide(event, ref, current, previous) {
  const result = spawnSync("bash", [script, event, ref, current, previous], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout.trim().split(/\r?\n/).filter(Boolean), stderr: result.stderr };
}

test("master 推送且版本號有變:發行並標為最新", () => {
  const decision = decide("push", "refs/heads/master", "0.3.0", "0.2.0");
  assert.equal(decision.status, 0);
  assert.deepEqual(decision.stdout, ["release=true", "latest=true"]);
});

test("master 推送但版本號沒變:不發行", () => {
  const decision = decide("push", "refs/heads/master", "0.2.0", "0.2.0");
  assert.equal(decision.status, 0);
  assert.deepEqual(decision.stdout, ["release=false", "latest=false"]);
});

test("master 推送且之前沒有版本號:算有變", () => {
  const decision = decide("push", "refs/heads/master", "0.1.0", "none");
  assert.deepEqual(decision.stdout, ["release=true", "latest=true"]);
});

test("release/* 推送且版本號有變:發行但不標為最新", () => {
  const decision = decide("push", "refs/heads/release/0.55", "0.55.1", "0.55.0");
  assert.equal(decision.status, 0);
  assert.deepEqual(decision.stdout, ["release=true", "latest=false"]);
});

test("release/* 推送但版本號沒變:不發行", () => {
  const decision = decide("push", "refs/heads/release/0.55", "0.55.0", "0.55.0");
  assert.deepEqual(decision.stdout, ["release=false", "latest=false"]);
});

test("release/* 手動觸發:發行但不標為最新", () => {
  const decision = decide("workflow_dispatch", "refs/heads/release/0.55", "0.55.1", "0.55.1");
  assert.equal(decision.status, 0);
  assert.deepEqual(decision.stdout, ["release=true", "latest=false"]);
});

test("master 手動觸發:發行並標為最新", () => {
  const decision = decide("workflow_dispatch", "refs/heads/master", "0.2.0", "0.2.0");
  assert.deepEqual(decision.stdout, ["release=true", "latest=true"]);
});

for (const ref of ["refs/heads/feature/x", "refs/heads/integration/0.56.0", "refs/heads/releases/1", "refs/heads/release", "refs/heads/release/", "refs/tags/v1.0.0", "refs/pull/1/merge"]) {
  for (const event of ["push", "workflow_dispatch"]) {
    test(`${ref} 不能發行(${event})`, () => {
      const decision = decide(event, ref, "9.9.9", "0.0.1");
      assert.notEqual(decision.status, 0);
      assert.deepEqual(decision.stdout, []);
    });
  }
}

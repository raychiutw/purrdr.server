// 中繼版本守門:產物變了就要升 relay/version.json,否則 App 與中繼 client 不會更新已部署的中繼。
// 每個案例都是一個小 git repo:base 是目前的中繼,再改工作目錄,對 base 執行守門腳本,看結束碼與訊息。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const guard = join(root, "scripts", "relay-version-guard.mjs");
const work = realpathSync(mkdtempSync(join(tmpdir(), "relay-version-guard-")));
after(() => rmSync(work, { recursive: true, force: true }));

const identity = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test", GIT_CONFIG_GLOBAL: "/dev/null" };

/** base 固定是 2.0.9(十進位進位的邊界);edit 收到的函式把檔案裡的一段文字換掉,找不到那段就失敗。 */
function check(edit, { base = "HEAD" } = {}) {
  const repo = mkdtempSync(join(work, "repo-"));
  for (const path of ["relay/src", "relay/wrangler.jsonc", "relay/tsconfig.json", "scripts/relay-artifact.mjs"]) {
    cpSync(join(root, path), join(repo, path), { recursive: true });
  }
  writeFileSync(join(repo, "relay/version.json"), '{ "version": "2.0.9" }\n');
  symlinkSync(realpathSync(join(root, "node_modules")), join(repo, "node_modules"));
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, ...identity } });
    assert.equal(result.status, 0, result.stderr);
  };
  git("init", "-q");
  git("add", "relay", "scripts");
  git("commit", "-q", "-m", "base");
  edit((path, from, to) => {
    const text = readFileSync(join(repo, path), "utf8");
    assert.ok(text.includes(from), `${path} 沒有「${from}」`);
    writeFileSync(join(repo, path), text.replace(from, to));
  });
  const result = spawnSync(process.execPath, [guard, base], { cwd: repo, encoding: "utf8" });
  return { status: result.status, output: result.stdout + result.stderr };
}

// 長度不變:manifest 只記大小,要看 index.js 的內容才分得出來。
const changeBehavior = (replace) => replace("relay/src/index.ts", '"apac-ne"', '"apac-se"');
const setVersion = (version) => (replace) => replace("relay/version.json", "2.0.9", version);

test("改了中繼行為但沒升版:擋下,並說明要升哪個檔案", () => {
  const { status, output } = check(changeBehavior);
  assert.equal(status, 1, output);
  assert.match(output, /::error.*relay\/version\.json/);
});

test("只改註解、縮排與換行:放行", () => {
  const { status, output } = check((replace) => {
    replace("relay/src/index.ts", "// 房間建在第一次 get() 附近的機房且不再搬", "// 換一種說法\n\n/* 多一段註解 */\n// 房間");
    replace("relay/src/index.ts", "export { Room };", "export {\n    Room,\n};");
    replace("relay/wrangler.jsonc", "// Free 方案", "// 免費方案");
  });
  assert.equal(status, 0, output);
});

test("改了中繼行為也升版:放行(版本逐段比數字,2.0.10 比 2.0.9 新)", () => {
  const { status, output } = check((replace) => {
    changeBehavior(replace);
    setVersion("2.0.10")(replace);
  });
  assert.equal(status, 0, output);
});

test("版本降回舊版:擋下,並寫出兩邊的版本(App 不會用舊版蓋掉新版)", () => {
  const { status, output } = check(setVersion("2.0.8"));
  assert.equal(status, 1, output);
  assert.match(output, /::error.*2\.0\.9.*2\.0\.8/);
});

test("只有建置腳本改變上傳 metadata、程式不變,沒升版:擋下", () => {
  const { status, output } = check((replace) => replace("scripts/relay-artifact.mjs", "observability: config.observability", "observability: { enabled: false }"));
  assert.equal(status, 1, output);
  assert.match(output, /::error.*relay\/version\.json/);
});

test("讀不到 base:失敗,不當成沒有改變", () => {
  const { status, output } = check(() => {}, { base: "no-such-commit" });
  assert.notEqual(status, 0, output);
});

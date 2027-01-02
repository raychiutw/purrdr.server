// 中繼版本守門:中繼的建置產物與 base 不同時,relay/version.json 必須升版。
// App 與中繼 client 只比版本號決定要不要更新使用者帳號裡的中繼;忘了升版,已部署的使用者就拿不到改動(docs/backend.md「版本規則」)。
// 用法(在 repo 根目錄,先 npm ci):node scripts/relay-version-guard.mjs <base commit>
//
// 比的是 minify 後的產物,所以只改註解或格式不會擋。兩邊用同一份 node_modules 建置,升級打包工具造成的差異也不算。
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = process.argv[2];
const repo = process.cwd();

/** 在暫存資料夾以那一份自己的 relay-artifact.mjs 建出產物,回傳內容;不動 repo 裡的 relay-artifact/。 */
function build(populate) {
  // realpath:relay-artifact.mjs 以路徑判斷是否直接執行,macOS 的暫存資料夾是 symlink。
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "relay-version-")));
  try {
    populate(dir);
    symlinkSync(realpathSync(join(repo, "node_modules")), join(dir, "node_modules"));
    execFileSync(process.execPath, [join(dir, "scripts", "relay-artifact.mjs")], { cwd: dir, stdio: ["ignore", "ignore", "inherit"] });
    return ["index.js", "manifest.json"].map((name) => readFileSync(join(dir, "relay-artifact", name), "utf8")).join("\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function fail(message) {
  console.log(`::error file=relay/version.json::${message}`);
  process.exit(1);
}

/** 版本比較:正數是 a 比較新。只收 x.y.z(App 與中繼 client 也是這樣比)。 */
function compareVersions(a, b) {
  const [left, right] = [a, b].map((version) => {
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`relay/version.json 的版本不是 x.y.z:${version}`);
    return version.split(".").map(Number);
  });
  return left.map((part, index) => part - right[index]).find((diff) => diff !== 0) ?? 0;
}

const git = (...args) => execFileSync("git", args, { cwd: repo, maxBuffer: 64 * 1024 * 1024 });
const baseVersion = JSON.parse(git("show", `${base}:relay/version.json`)).version;
const { version } = JSON.parse(readFileSync(join(repo, "relay", "version.json"), "utf8"));
const change = compareVersions(version, baseVersion);
if (change > 0) {
  console.log(`中繼版本 ${baseVersion} → ${version},已升版`);
  process.exit(0);
}
if (change < 0) fail(`中繼版本只增不減:base 是 ${baseVersion},這裡是 ${version}`);

const before = build((dir) => {
  execFileSync("tar", ["-x", "-C", dir], { input: git("archive", base, "relay", "scripts") });
});
const after = build((dir) => {
  for (const name of ["relay", "scripts"]) cpSync(join(repo, name), join(dir, name), { recursive: true });
});

if (before !== after) fail(`中繼產物與 base 不同,版本卻還是 ${version}:請升 relay/version.json(規則見 docs/backend.md「版本規則」)`);
console.log(`中繼產物與 base 相同,版本 ${version} 不必升(不含打包工具升級造成的差異)`);

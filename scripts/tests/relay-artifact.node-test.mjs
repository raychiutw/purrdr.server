// 中繼的可上傳建置產物(purrdr.server#97):App 打包它,以 Cloudflare API multipart 上傳到會員帳號。
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildRelayArtifact, GZIP_LIMIT_BYTES } from "../relay-artifact.mjs";

const outDir = mkdtempSync(join(tmpdir(), "relay-artifact-"));
const { manifest } = buildRelayArtifact({ outDir });
const moduleText = readFileSync(join(outDir, manifest.mainModule), "utf8");

test("版本號等於 relay/version.json,且是語意化版本", () => {
  const { version } = JSON.parse(readFileSync(new URL("../../relay/version.json", import.meta.url), "utf8"));
  assert.equal(manifest.version, version);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
});

test("產物是單一 ES module,有 default export 與 Room 類別 export,版本寫進程式", () => {
  assert.match(moduleText, /\bexport\s*\{[^}]*\bas default\b/);
  assert.match(moduleText, /\bRoom\b/);
  assert.ok(moduleText.includes(manifest.version));
  assert.doesNotMatch(moduleText, /^import\s/m);
});

test("上傳 metadata 帶 DO binding;首次部署多帶 new_sqlite_classes migration,更新不帶", () => {
  const binding = { type: "durable_object_namespace", name: "ROOM", class_name: "Room" };
  assert.equal(manifest.initialMetadata.main_module, manifest.mainModule);
  assert.deepEqual(manifest.initialMetadata.bindings.filter((item) => item.type === "durable_object_namespace"), [binding]);
  assert.deepEqual(manifest.initialMetadata.migrations, { new_tag: "v1", new_sqlite_classes: ["Room"] });
  assert.deepEqual(manifest.updateMetadata.bindings.filter((item) => item.type === "durable_object_namespace"), [binding]);
  assert.equal(manifest.updateMetadata.migrations, undefined);
  assert.equal(manifest.updateMetadata.compatibility_date, manifest.initialMetadata.compatibility_date);
});

test("不需要任何部署端變數:沒有 plain_text binding,也不提 BACKEND_URL(中繼不連後台)", () => {
  assert.equal("requiredVars" in manifest, false);
  for (const metadata of [manifest.initialMetadata, manifest.updateMetadata]) {
    assert.deepEqual(metadata.bindings, [{ type: "durable_object_namespace", name: "ROOM", class_name: "Room" }]);
  }
  assert.doesNotMatch(moduleText, /BACKEND_URL|RELAY_REPORT_SECRET|jwks/i);
});

test("上傳 metadata 關掉 invocation log(它會記下請求 header 與房間 id),保留自訂的聚合日誌", () => {
  const observability = { enabled: true, logs: { enabled: true, invocation_logs: false } };
  assert.deepEqual(manifest.initialMetadata.observability, observability);
  assert.deepEqual(manifest.updateMetadata.observability, observability);
});

test("版本是 2.x(房間金鑰驗證與舊的憑證驗證不相容)", () => {
  assert.match(manifest.version, /^([2-9]|\d{2,})\./);
});

test("壓縮後大小在免費方案上限 3 MB 內,manifest 記錄實際大小", () => {
  assert.equal(GZIP_LIMIT_BYTES, 3 * 1024 * 1024);
  assert.ok(manifest.gzipBytes > 0 && manifest.gzipBytes <= GZIP_LIMIT_BYTES);
});

test("超過上限時建置失敗", () => {
  assert.throws(() => buildRelayArtifact({ outDir, gzipLimitBytes: 100 }), /3 MB|上限/);
});

test.after(() => rmSync(outDir, { recursive: true, force: true }));

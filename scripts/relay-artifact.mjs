// 建出中繼可上傳的產物(purrdr.server#97):單一 ES module、manifest(版本、上傳 metadata、大小)。
// 只在本機以 wrangler --dry-run 打包,不連 Cloudflare。
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

/// 免費方案的 Worker 壓縮後大小上限。
export const GZIP_LIMIT_BYTES = 3 * 1024 * 1024;

const root = fileURLToPath(new URL("..", import.meta.url));
const relayConfigPath = join(root, "relay", "wrangler.jsonc");
const MAIN_MODULE = "index.js";
/// 部署時由部署端以 plain_text binding 帶入的設定名稱(ADR-0021):中繼只需要後台網址來抓憑證公鑰。
const REQUIRED_VARS = ["BACKEND_URL"];

// wrangler.jsonc 只有整行註解,濾掉再 parse。
function readRelayConfig() {
  const text = readFileSync(relayConfigPath, "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
  return JSON.parse(text);
}

export function buildRelayArtifact({ outDir = join(root, "relay-artifact"), gzipLimitBytes = GZIP_LIMIT_BYTES } = {}) {
  const config = readRelayConfig();
  const { version } = JSON.parse(readFileSync(join(root, "relay", "version.json"), "utf8"));
  const bundleDir = mkdtempSync(join(tmpdir(), "relay-bundle-"));
  try {
    // --env="" 指頂層設定(設定檔另有 stage 環境)。
    const wranglerBin = join(root, "node_modules", "wrangler", "bin", "wrangler.js");
    execFileSync(process.execPath, [wranglerBin, "deploy", "--dry-run", "--minify", "--env=", "--outdir", bundleDir, "--config", relayConfigPath], { cwd: root, stdio: "pipe" });

    const bundled = join(bundleDir, MAIN_MODULE);
    // 產物不附 source map,拿掉指向它的註解。
    writeFileSync(bundled, readFileSync(bundled, "utf8").replace(/\n\/\/# sourceMappingURL=.*\s*$/, "\n"));
    const gzipBytes = gzipSync(readFileSync(bundled)).length;
    if (gzipBytes > gzipLimitBytes) {
      throw new Error(`中繼產物壓縮後 ${gzipBytes} bytes,超過免費方案上限 ${gzipLimitBytes} bytes(3 MB)`);
    }

    const bindings = config.durable_objects.bindings.map((binding) => ({ type: "durable_object_namespace", name: binding.name, class_name: binding.class_name }));
    // plain_text binding 的 text 由部署端填,產物不帶值。
    const varBindings = REQUIRED_VARS.map((name) => ({ type: "plain_text", name }));
    const migration = config.migrations[0];
    const updateMetadata = { main_module: MAIN_MODULE, compatibility_date: config.compatibility_date, bindings: [...bindings, ...varBindings] };
    const manifest = {
      version,
      mainModule: MAIN_MODULE,
      bytes: statSync(bundled).size,
      gzipBytes,
      requiredVars: REQUIRED_VARS,
      initialMetadata: { ...updateMetadata, migrations: { new_tag: migration.tag, new_sqlite_classes: migration.new_sqlite_classes } },
      updateMetadata,
    };

    mkdirSync(outDir, { recursive: true });
    copyFileSync(bundled, join(outDir, MAIN_MODULE));
    writeFileSync(join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    return { manifest, outDir };
  } finally {
    rmSync(bundleDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { manifest, outDir } = buildRelayArtifact();
  console.log(`中繼 ${manifest.version}:${outDir}(${manifest.bytes} bytes,gzip ${manifest.gzipBytes} bytes)`);
}

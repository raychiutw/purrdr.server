// wrangler.jsonc 的 env.stage 與頂層設定不能漂移(ADR-0001):bindings、vars、secrets 不會繼承,各寫一份,這裡檢查兩邊的 key 一致。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const path = fileURLToPath(new URL("../../wrangler.jsonc", import.meta.url));
// 只有整行註解(`//` 開頭),沒有行尾註解,可以直接濾掉再 parse。
const config = JSON.parse(
  readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n"),
);
const stage = config.env.stage;
const keys = (object) => Object.keys(object).sort();

test("stage 的 vars 與頂層的 key 相同", () => {
  assert.deepEqual(keys(stage.vars), keys(config.vars));
});

test("stage 的 secrets.required 與頂層相同", () => {
  assert.deepEqual([...stage.secrets.required].sort(), [...config.secrets.required].sort());
});

test("stage 宣告了頂層有的每一種 binding", () => {
  for (const key of ["d1_databases", "queues", "ratelimits", "triggers"]) {
    assert.ok(stage[key], `env.stage 缺 ${key}`);
  }
  assert.equal(stage.d1_databases[0].binding, config.d1_databases[0].binding);
  assert.equal(stage.queues.producers[0].binding, config.queues.producers[0].binding);
  assert.equal(stage.ratelimits[0].name, config.ratelimits[0].name);
});

test("stage 的資源名稱與 production 分開", () => {
  assert.notEqual(stage.d1_databases[0].database_name, config.d1_databases[0].database_name);
  assert.notEqual(stage.queues.producers[0].queue, config.queues.producers[0].queue);
  assert.notEqual(stage.queues.consumers[0].dead_letter_queue, config.queues.consumers[0].dead_letter_queue);
  assert.notEqual(stage.ratelimits[0].namespace_id, config.ratelimits[0].namespace_id);
});

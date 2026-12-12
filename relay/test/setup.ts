import { reset } from "cloudflare:test";
import { afterEach, beforeEach } from "vitest";
import { backend, nextTestEpoch } from "./helpers";

beforeEach(() => {
  nextTestEpoch();
  backend.install();
});

/// 每個測試後清掉所有房間(關閉連線、刪除儲存),測試之間才不會互相影響。
afterEach(async () => {
  backend.uninstall();
  await reset();
});

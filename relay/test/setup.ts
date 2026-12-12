import { reset } from "cloudflare:test";
import { afterEach } from "vitest";

/// 每個測試後清掉所有房間(關閉連線、刪除儲存),測試之間才不會互相影響。
afterEach(async () => {
  await reset();
});

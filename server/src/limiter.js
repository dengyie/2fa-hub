// 进程内固定窗口限流（单实例部署足够；多实例时换 Redis 再说）
const buckets = new Map();
let lastSweep = 0;

/** 每 windowMs 最多 max 次；超出返回 false。key 建议带维度（如 `login:${ip}:${email}`） */
export function allow(key, max, windowMs) {
  const now = Date.now();
  // 惰性全量清扫：每 5 分钟一次，不再等 10k 阈值——高基数 key（per-IP/per-email 维度）
  // 在达到阈值前就会长期占用内存；单次 O(buckets) 扫描远小于一次限流判定成本
  if (now - lastSweep > 300_000) {
    lastSweep = now;
    for (const [k, v] of buckets) if (now > v.resetAt) buckets.delete(k);
  }
  const b = buckets.get(key);
  if (!b || now > b.resetAt) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  b.count += 1;
  return b.count <= max;
}

export function reset(key) {
  buckets.delete(key);
}

/** 仅测试用：只读视图，便于断言/清理限流状态 */
export function inspect() {
  return buckets;
}

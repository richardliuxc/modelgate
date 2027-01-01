/* 对外 Key 的读取缓存
 *
 * 每个转发请求都要按 key_hash 查一次库，长连接一多就是纯开销；这里缓存 10 秒。
 * 管理端改 Key（停用/删/改额度）时直接清缓存，不用等 TTL 过期。
 */
const TTL = 10_000;
const cache = new Map(); // key_hash -> { row, at }

export function getCachedKey(hash) {
  const hit = cache.get(hash);
  if (!hit) return null;
  if (Date.now() - hit.at >= TTL) {
    cache.delete(hash);
    return null;
  }
  return hit.row;
}

export function putCachedKey(hash, row) {
  /* 查不到就不缓存：新建的 Key 立刻可用 */
  if (!row) return;
  if (cache.size > 1000) cache.clear();
  cache.set(hash, { row, at: Date.now() });
}

export function clearKeyCache() {
  cache.clear();
}

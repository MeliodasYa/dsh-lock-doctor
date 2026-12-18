/**
 * Token-fenced atomic Redis lock (SET NX PX + Lua CAS unlock) & canonical lock ordering generator.
 */
export function generate({ input = "prefix=lock:payout ttlMs=10000" } = {}) {
  const cfg = { prefix: "lock:payout", ttlMs: 10000 };
  for (const tok of String(input || "").trim().split(/\s+/).filter(Boolean)) {
    const eq = tok.indexOf("=");
    if (eq <= 0) return { ok: false, error: "Provide key=value options, e.g. 'prefix=lock:payout ttlMs=10000'." };
    const k = tok.slice(0, eq).trim().toLowerCase();
    const v = tok.slice(eq + 1).trim();
    if (k === "prefix") cfg.prefix = v;
    else if (k === "ttlms" || k === "ttl") cfg.ttlMs = Number(v);
    else return { ok: false, error: `Unknown option '${k}'. Supported: prefix, ttlMs.` };
  }

  if (!/^[a-z0-9:_-]{2,64}$/i.test(cfg.prefix)) {
    return { ok: false, error: "prefix must contain only letters, digits, ':', '_' or '-'." };
  }
  if (!Number.isInteger(cfg.ttlMs) || cfg.ttlMs < 100 || cfg.ttlMs > 600000) {
    return { ok: false, error: "ttlMs must be an integer between 100 and 600000." };
  }

  const js = `import crypto from "node:crypto";

export const LOCK_PREFIX = ${JSON.stringify(cfg.prefix)};
export const LOCK_TTL_MS = ${cfg.ttlMs};
export const UNLOCK_LUA = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

export async function acquireFencedLock(redis, resourceId, ttlMs = LOCK_TTL_MS) {
  const key = \`\${LOCK_PREFIX}:\${resourceId}\`;
  const token = crypto.randomUUID();
  const ok = await redis.set(key, token, { NX: true, PX: ttlMs });
  return ok ? { key, token } : null;
}

export async function releaseFencedLock(redis, lock) {
  if (!lock?.key || !lock?.token) return 0;
  return redis.eval(UNLOCK_LUA, { keys: [lock.key], arguments: [lock.token] });
}

export function sortLockKeys(ids) {
  return [...new Set(ids.map(String))].sort();
}
`;

  const py = `import uuid

LOCK_PREFIX = ${JSON.stringify(cfg.prefix)}
LOCK_TTL_MS = ${cfg.ttlMs}
UNLOCK_LUA = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end"


def acquire_fenced_lock(redis_client, resource_id: str, ttl_ms: int = LOCK_TTL_MS):
    key = f"{LOCK_PREFIX}:{resource_id}"
    token = str(uuid.uuid4())
    acquired = redis_client.set(key, token, nx=True, px=ttl_ms)
    return (key, token) if acquired else None


def release_fenced_lock(redis_client, key: str, token: str) -> int:
    return int(redis_client.eval(UNLOCK_LUA, 1, key, token))


# Always sort lock targets + set local lock_timeout before FOR UPDATE in SQL transactions:
# SET LOCAL lock_timeout = '3s';
def sort_lock_keys(ids) -> list[str]:
    return sorted({str(x) for x in ids})
`;

  return { ok: true, config: cfg, js, py, code: `// ===== Node.js =====\n${js}\n# ===== Python =====\n${py}` };
}

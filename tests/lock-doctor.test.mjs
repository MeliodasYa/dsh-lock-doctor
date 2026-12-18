import assert from "node:assert/strict";
import test from "node:test";
import { apply as applyPlugin } from "../index.mjs";
import { generate } from "../server/generator.mjs";
import { scanText } from "../server/scanner.mjs";

test("Catches non-atomic SETNX, plain DEL unlock, HTTP inside tx, unbounded FOR UPDATE & unsorted multi-locks", () => {
  const dirty = `
async function run(accountIds) {
  await redis.setnx("lock:p", "1");
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw\`SELECT * FROM acct FOR UPDATE\`;
    await fetch("https://api.example.com/payout");
  });
  for (const id of accountIds) {
    await acquire(id);
  }
  await redis.del(payoutLock);
}
`;
  const rules = new Set(scanText(dirty, "src/payout.ts").map((f) => f.ruleId));
  for (const r of [
    "REDIS_SETNX_WITHOUT_ATOMIC_TTL",
    "DB_LOCK_WITHOUT_TIMEOUT",
    "NETWORK_IO_INSIDE_DB_TRANSACTION",
    "UNORDERED_MULTI_ID_LOCK",
    "REDIS_UNLOCK_WITHOUT_OWNER_TOKEN",
  ]) {
    assert.ok(rules.has(r), r);
  }
});

test("Fenced Lua lock generator orders keys canonically & passes self-audit cleanly", async () => {
  assert.equal(generate({ input: "prefix=bad! ttlMs=10" }).ok, false);
  const res = generate({ input: "prefix=lock:payout ttlMs=10000" });
  assert.equal(res.ok, true);
  assert.equal(scanText(res.js, "lock.mjs").length, 0);
  assert.equal(scanText(res.py, "lock.py").length, 0);

  const mod = await import("data:text/javascript," + encodeURIComponent(res.js));
  assert.deepEqual(mod.sortLockKeys(["b", "a", "b"]), ["a", "b"]);
  const store = new Map();
  const fakeRedis = {
    async set(k, v, opts) { if (opts?.NX && store.has(k)) return null; store.set(k, v); return "OK"; },
    async eval(_lua, { keys, arguments: args }) { if (store.get(keys[0]) === args[0]) { store.delete(keys[0]); return 1; } return 0; },
  };
  const lock = await mod.acquireFencedLock(fakeRedis, "acct-1");
  assert.ok(lock?.token);
  assert.equal(await mod.releaseFencedLock(fakeRedis, { key: lock.key, token: "wrong-token" }), 0);
  assert.equal(await mod.releaseFencedLock(fakeRedis, lock), 1);
});

test("Cordis plugin registration enforces ownerAdmission 403/200", async () => {
  const routes = []; const tools = [];
  applyPlugin({
    inject(deps, fn) {
      if (deps.includes("tools")) fn({ tools: { register: (t) => tools.push(t) } });
      if (deps.includes("webServer")) fn({ connection: { admit: () => ({ peer: { principal: { kind: "owner" } } }) }, webServer: { register: (r) => routes.push(r) } });
    },
  });
  assert.equal(tools.length, 2);
  let status = 0;
  const res = { headersSent: false, writeHead(s) { status = s; }, end() {} };
  await routes[0].handler({ url: "/dsh-lock-doctor/api/state", method: "GET" }, res, { principal: { kind: "guest" } });
  assert.equal(status, 403);
  await routes[0].handler({ url: "/dsh-lock-doctor/api/state", method: "GET" }, res, { principal: { kind: "owner" } });
  assert.equal(status, 200);
});

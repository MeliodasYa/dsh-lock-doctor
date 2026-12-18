/**
 * Distributed lock & database deadlock scanner for JS/TS, Python and SQL (zero dependencies).
 */
import path from "node:path";

const EXTS = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".mts", ".cts", ".py", ".sql"]);

export function isEligibleFile(filePath) {
  const norm = String(filePath || "").toLowerCase();
  if (norm.endsWith(".d.ts") || norm.endsWith(".min.js")) return false;
  return EXTS.has(path.extname(norm));
}

function codeLines(text, ext) {
  let src = String(text || "");
  if (ext !== ".py" && ext !== ".sql") src = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
  return src.split(/\r?\n/).map((line) => {
    if (ext === ".py") return line.replace(/(^|\s)#.*$/, "$1");
    if (ext === ".sql") return line.replace(/--.*$/, "");
    return line.replace(/(^|[^:"'`\\])\/\/.*$/, "$1");
  });
}

export function scanText(rawText, fileLabel = "src/payout.ts") {
  const ext = path.extname(String(fileLabel).toLowerCase());
  const rawLines = String(rawText || "").split(/\r?\n/);
  const lines = codeLines(rawText, ext);
  const fullCode = lines.join("\n");
  const hasLockTimeout = /\block_timeout\b|\bstatement_timeout\b|\binnodb_lock_wait_timeout\b/i.test(fullCode);
  const findings = [];
  const push = (ruleId, severity, i, col, message, fixHint) => {
    findings.push({ ruleId, severity, file: fileLabel, line: i + 1, column: Math.max(1, col + 1), snippet: String(rawLines[i] || "").trim().slice(0, 140), message, fixHint });
  };
  const win = (a, b) => lines.slice(Math.max(0, a), Math.min(lines.length, b)).join("\n");

  for (let i = 0; i < lines.length; i += 1) {
    const code = lines[i];
    if (!code.trim()) continue;

    // 1. REDIS_SETNX_WITHOUT_ATOMIC_TTL
    const setnxM = /\.(?:setnx|setNX)\s*\(/.exec(code) || /\.set\s*\([^)\n]*\bNX\b(?![^)\n]*\b(?:EX|PX)\b)/.exec(code);
    if (setnxM) {
      push("REDIS_SETNX_WITHOUT_ATOMIC_TTL", "CRITICAL", i, setnxM.index,
        "Non-atomic Redis `SETNX` without inline TTL leaves a permanent orphaned lock if the worker crashes before calling `EXPIRE`.",
        "Acquire with one atomic command: `SET key token NX PX ttlMs`.");
    }

    // 2. REDIS_UNLOCK_WITHOUT_OWNER_TOKEN
    const delM = /\.(?:del|delete|unlink)\s*\(\s*\w*(?:lock|Lock|LOCK|mutex|Mutex)\w*\s*\)/.exec(code);
    if (delM) {
      push("REDIS_UNLOCK_WITHOUT_OWNER_TOKEN", "CRITICAL", i, delM.index,
        "Calling plain `DEL` on a distributed lock can delete another worker's freshly acquired lock if our lease already expired.",
        "Unlock via an atomic Lua compare-and-delete script verifying `redis.call('get', KEYS[1]) == ARGV[1]`.");
    }

    // 3. NETWORK_IO_INSIDE_DB_TRANSACTION
    const txM = /(?:\$transaction|transaction\.atomic|session\.begin)\s*\(/.exec(code);
    if (txM && /\b(?:fetch|axios|requests\.(?:get|post)|httpx\.|sendMail)\b/.test(win(i + 1, i + 13))) {
      push("NETWORK_IO_INSIDE_DB_TRANSACTION", "HIGH", i, txM.index,
        "External network/HTTP call inside an open DB transaction holds row locks and connection pool slots during remote latency spikes.",
        "Move remote HTTP calls outside the transaction and coordinate state via an idempotent outbox/state machine.");
    }

    // 4. DB_LOCK_WITHOUT_TIMEOUT
    const forUpdM = /\bFOR\s+UPDATE\b(?![^\n]*(?:NOWAIT|SKIP\s+LOCKED))/i.exec(code);
    if (forUpdM && !hasLockTimeout) {
      push("DB_LOCK_WITHOUT_TIMEOUT", "MEDIUM", i, forUpdM.index,
        "`FOR UPDATE` without `lock_timeout` or `NOWAIT`/`SKIP LOCKED` can hang worker threads indefinitely behind contended transactions.",
        "Set `SET LOCAL lock_timeout = '3s'` inside the transaction or append `NOWAIT`/`SKIP LOCKED`.");
    }

    // 5. UNORDERED_MULTI_ID_LOCK
    const loopM = /\bfor\s*\([^)]*\b(?:ids|keys|accountIds|lockKeys)\b[^)]*\)|\bfor\s+\w+\s+in\s+(?:ids|keys|lock_keys)\b/.exec(code);
    if (loopM && /\b(?:lock|acquire|FOR\s+UPDATE|with_for_update)\b/i.test(win(i, i + 6)) && !/\.sort\s*\(|\bsorted\s*\(/.test(win(i - 4, i + 2))) {
      push("UNORDERED_MULTI_ID_LOCK", "MEDIUM", i, loopM.index,
        "Acquiring multiple entity/key locks in caller-supplied order causes classic AB-BA cyclic deadlocks across concurrent requests.",
        "Canonicalize lock order cleanly first (`const ordered = [...ids].sort()` / `sorted(ids)`).");
    }
  }

  return findings;
}

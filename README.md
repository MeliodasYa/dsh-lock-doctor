# dsh-lock-doctor

Zero-token distributed lock & database deadlock auditor for JS/TS and Python: flags non-atomic Redis SETNX+EXPIRE pairs, plain DEL unlocks without Lua owner-token checks, external HTTP calls inside DB transactions, missing lock timeouts, and unsorted multi-ID locks, plus a fenced Lua lock generator.

Built for **DeepSeek Harness (`dsh`)**: zero npm dependencies, zero LLM tokens, owner-only API routes.

## Agent tools

- `lock_doctor_scan`: Scan JS/TS, Python and SQL files for distributed-lock and deadlock hazards: non-atomic SETNX, plain DEL unlocks, network I/O inside transactions, unbounded FOR UPDATE, and unsorted multi-ID locking.
- `lock_doctor_generate_lock`: Generate Node.js & Python token-fenced atomic Redis locks (SET NX PX + Lua compare-and-del) and sorted multi-ID lock ordering from 'prefix=lock:payout ttlMs=10000'.

## Develop

```bash
npm run check
```

## License

MIT

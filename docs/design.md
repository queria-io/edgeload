# edgeload Design Notes

These notes are about `--on cloudflare`; section 8 is about `--on lambda`. Without `--on`, `src/cli/local.ts` sends the requests from Node.js, with the same steps, histogram and options as a Runner.

Architecture decisions derived from Cloudflare Workers / Durable Objects platform limits and `workerd` runtime behavior. Values marked **estimate (unmeasured)** have not been benchmarked against production Cloudflare infrastructure. All types and HTTP endpoints match [`src/protocol.ts`](../src/protocol.ts).

## 1. Durable Object Throughput & Sharding

| Platform Limit | Value (Workers Paid) | Impact on Runner DO |
| --- | --- | --- |
| Simultaneous outbound connections | **6** waiting for response headers per invocation | Hard un-queued ceiling of `6 / TTFB` req/s (Little's Law); a 7th pending `fetch` queues in the runtime and inflates measured latency. Slot frees once response headers arrive (body streaming no longer holds it). |
| Inbound throughput (soft limit) | **~1,000 req/s** per DO (single-threaded) | Not a bottleneck; Runners only receive `start`, periodic `status`, `stop`, and alarms. |
| Active CPU time per invocation | **30 s** default, configurable up to **5 min** (`limits.cpu_ms`) | Simple `fetch` + histogram update is ~0.05–0.2 ms CPU (**estimate (unmeasured)**); 50 req/s uses ~2.5–10 ms CPU/s. (Workers Free is **10 ms**, unusable.) |
| Memory | **128 MB** per V8 isolate (shared across colocated DOs of the same class) | Runner state (fixed histogram + counters + bounded in-flight promises) stays < 1 MB (**estimate (unmeasured)**). Unread response bodies should be cancelled/drained promptly. |

**Decision — max rate per Runner & sharding:** Cap each Runner at **`MAX_RATE_PER_RUNNER = 50` iter/s** (**estimate (unmeasured)**, targeting ≤100 ms TTFB with headroom below the `6 / 0.1 s = 60 req/s` queueing cliff). For a slower target, `options.ratePerRunner` lowers the cap, so that more Runners share the rate. For a total `options.rate` across `R = regions.length` (default 3 regions: `["wnam", "weur", "apac"]`):

```text
regionRate = options.rate / R
N          = max(1, ceil(regionRate / ratePerRunner))   // Runners per region (ratePerRunner = 50 by default)
runnerRate = regionRate / N                  // iter/s per Runner
```

Because `StartRunRequest` sends only `options` (`rate`, `regions`, `ratePerRunner`), the Coordinator computes `N` deterministically and reports it via `RegionStatus.runners`; the CLI can apply the same formula locally for pre-run cost estimates. Example: `1,000 iter/s` across 3 regions → `333.33 iter/s` per region → **`N = 7` Runners/region (`21` Runners total)** at `~47.6 iter/s` each.

## 2. Subrequest Limits

- **Workers Paid:** **10,000 subrequests** per invocation by default, configurable up to **10,000,000** via `limits.subrequests`. Each HTTP redirect hop counts as an additional subrequest.
- **Workers Free:** **50 external subrequests** (and 1,000 internal Cloudflare service subrequests) per invocation. Combined with the 10 ms CPU cap, edgeload requires **Workers Paid**.
- **Durable Objects & budget resets:** DOs inherit Workers subrequest limits. In `workerd` (`src/workerd/io/io-context.c++`), `IncomingRequest::delivered()` invokes `limitEnforcer->topUpActor()` on each incoming request or `alarm()` invocation, replenishing the per-invocation subrequest and CPU budgets. A single long-lived request never resets its counter mid-flight.
- **Implication for multi-minute runs:** At 50 iter/s (3,000 req/min), one long-lived invocation would exhaust the default 10,000-subrequest budget in ~3.3 minutes (sooner with multi-request scenarios or redirects). Running work in **chained 10-second alarm slices** uses ~500 subrequests per slice (well below 10,000 even for multi-request scenarios), stays far under the **15-minute alarm wall-time cap**, and supports arbitrary durations (e.g. `"1h"`).

## 3. `locationHint` Placement

- **Accepted hints:** `wnam`, `enam`, `sam`, `weur`, `eeur`, `apac`, `oc`, `afr`, `me` (the 9 values in `Region` in `src/protocol.ts`). Cloudflare also accepts sub-region hints `apac-ne` and `apac-se` (optional future addition).
- **Reliability:** Best-effort (not a compliance jurisdiction). Cloudflare selects a DO-capable data center minimizing latency from the hinted region. Per Cloudflare docs, `sam`, `afr`, and `me` currently do not spawn DOs in-region and fall back to a nearby supported location (e.g. `sam` spawns in `enam`).
- **Sticky on creation → fresh IDs per run:** `locationHint` is evaluated **only** when a DO is first instantiated (on the first RPC/fetch to a stub, not on `get()`). Once created, a DO never moves. Every run must therefore use fresh run-scoped IDs: `env.RUNNER.idFromName(`${runId}:${region}:${i}`)` passed to `env.RUNNER.get(id, { locationHint: region })`.

## 4. Pacing Model

| Option | Verdict & Trade-offs |
| --- | --- |
| Pure alarm-driven ticks (100 ms alarms) | Rejected. Each alarm bills 1 DO request + storage write (25,200 alarms for a 2 min / 21-Runner run) and alarms can jitter during failover/maintenance. |
| Loop inside one long-lived request | Rejected. Holds caller connections open (exhausts Coordinator's 6-connection pool), never resets subrequest/CPU budgets, and aborts if caller disconnects. |
| Loop kept alive by `ctx.waitUntil` | Rejected. Prevents eviction for at most **15 min** per operation (breaks `"1h"` runs) and never resets subrequest/CPU budgets. |
| **Hybrid: 10 s alarm slices + 100 ms `scheduler.wait` ticks (Chosen)** | `start()` saves config and sets an immediate alarm, returning at once. Each `alarm()` runs a **10 s** slice (fresh subrequest/CPU/eviction budgets, only 12 alarms per Runner over 2 min) and chains the next alarm until `stopAt` or `stop()`. |

**Tick model (`dt = 100 ms`, 10 ticks/s):**
- Each Runner starts its pacing clock at its first tick and uses the shared `stopAt` deadline. Startup time contributes to the Coordinator's elapsed time for achieved RPS and adds no dropped iterations.
- Inside each 10 s slice, loop with `await scheduler.wait(delay, { signal })` driven by a per-Runner `AbortController` so `stop()` interrupts immediately.
- **Timer note (Spectre mitigation):** In production Workers, `Date.now()` and `performance.now()` stay frozen during pure CPU work and advance only across I/O (`fetch()`, `scheduler.wait()`, storage calls). Because every tick awaits `scheduler.wait()` and every request awaits `fetch()`, both tick scheduling and per-request latency (`performance.now()` before/after `fetch`) advance accurately.
- **Fractional rate & saturation:** By the end of tick `t` (from 0), a Runner has reached `Math.ceil((t + 1) * runnerRate * 0.1 - phase)` iterations. `phase` is the Runner's position among all Runners divided by their number, counting one Runner per region at a time. Runners therefore take turns, and a run whose Runners each start less than one iteration still adds up to `rate * duration`. Cap concurrent requests at **`MAX_IN_FLIGHT = 6`** per Runner. An iteration that sends a request while 6 are in flight waits for a slot before its response time is measured, and no iteration starts meanwhile. Pauses hold no slot; at most 2,000 iterations are open at a time. For one request per iteration, the header-wait ceiling is `6 / TTFB`. The 50 iter/s sizing assumes TTFB at or below about 120 ms and sufficiently short response handling. Set `ratePerRunner` below `6 / TTFB` for slower targets. Runners drop iterations that miss their 100 ms tick or exceed the in-flight cap and report them in `droppedIterations`.

The HTTP client reads the whole body of a response before it returns it, so the response time ends with the last byte and the slot is held until then. It returns redirect responses without following them so each outgoing destination goes through the allowlist check.

**Restarts:** A Runner saves its progress every 2 s. If its Durable Object restarts, it goes on from the saved tick when Cloudflare retries the alarm. The iterations missed meanwhile count as `droppedIterations`, and `restarts` says how often results of up to 2 s were lost.

## 5. Mergeable Latency Histogram

Runners maintain a fixed-bucket geometric log histogram paired with exact scalar aggregates (`count`, `sum`, `min`, `max`):

- **Buckets:** Growth factor `r = 1.03` (**≤1.48% max relative error** from geometric bucket midpoint):
  - Bucket `0`: `[0, 1)` ms (midpoint `0.5` ms)
  - Bucket `i` (`1 ≤ i ≤ 373`): `[1.03^(i-1), 1.03^i)` ms, index `Math.min(374, Math.floor(Math.log(ms) / Math.log(1.03)) + 1)`
  - Bucket `374` (overflow): `≥ 1.03^373 ≈ 61,417 ms`
- **Footprint:** **375** uint32 buckets = **1.5 KB** RAM per Runner; serialize non-zero entries or a plain array over RPC.
- **Merge & quantiles:** Element-wise addition (`buckets[i] += other.buckets[i]`, summing `count`/`sum`, taking `min`/`max`) is associative and lossless. `min`, `max`, and `mean = sum / count` are exact; `p50`/`p90`/`p95`/`p99` locate the bucket containing `ceil(q * count)`, return its geometric midpoint `1.03^(i - 0.5)` clamped to `[min, max]`, and populate `LatencySummary`. `distribution` groups the same buckets into at most 10 ranges, each the same factor wide.

## 6. Coordinator Architecture

- **Runtime import:** The CLI's esbuild bundle leaves `cloudflare:workers` external so workerd can resolve the Durable Object base class.
- **One Coordinator DO per run:** `POST /runs` generates `runId = crypto.randomUUID()`, calls `env.COORDINATOR.getByName(runId).start(runId, options)`, and returns `201 RunStatus`. Avoids a global singleton bottleneck and isolates run state.
- **Fan-out:** Coordinator persists run metadata (`id`, `state`, `options`, `startedAt`, `stopAt`, runner specs) and invokes `runner.start(...)` in parallel batches of **6** (matching the 6-connection waiting-for-headers cap; 21 Runners start in 4 sequential batches).
- **Pull vs. push:** **Pull** Runner snapshots on `GET /runs/:id` and on a **2 s Coordinator watchdog alarm** (avoiding continuous fan-in push traffic and keeping Runners unaware of the Coordinator). Cache snapshots briefly (e.g. 500 ms) so concurrent polls and watchdog checks don't double-poll Runners.
- **Stopping (`duration`, `abortOnErrorRate`, `DELETE /runs/:id`):**
  1. Every Runner checks `Date.now() >= stopAt` locally so runs always terminate even if the Coordinator is never polled again.
  2. On each 2 s watchdog alarm (and on `GET /runs/:id`), the Coordinator merges Runner snapshots. If `Date.now() >= stopAt` → state `"done"`; if `abortOnErrorRate` is set, `total.requests >= 100`, and `totalErrors / total.requests > abortOnErrorRate` → state `"aborted"` with `reason`.
  3. At `stopAt`, the Coordinator calls `runner.close()`: no request starts any more. It finishes the run when no response is due, at the latest after `timeout`, so that slow responses are not left out.
  4. On transition to `"done"`, `"aborted"`, or `"stopped"` (`DELETE /runs/:id`), Coordinator fans out idempotent `runner.stop()` (batches of 6), persists the final frozen `RunStatus`, and sets an alarm that deletes it a day later. Subsequent `GET /runs/:id` serves the cached `RunStatus` without waking Runners.

### Starting after a deploy

A deploy does not reach all regions at the same time. For some seconds, a region may have the previous version or no Worker at all, and a Durable Object that started with the previous version restarts when the new one arrives.

- The CLI starts a run with `POST /deploys/<deployed>/runs`. Any other version answers `404`, and the CLI asks again.
- The Coordinator then asks each Runner of the run for its version. The run starts when all of them have the version of the Coordinator. After 15 seconds, it answers `503`, and the CLI asks again for up to 2 minutes.
- All Runners begin at the same moment, 0.3 seconds per batch of 6 after the start. What a late Runner missed counts as skipped.
- A finished run fails if a region started no iteration and skipped none.

## 7. Pricing Inputs & Worked Example

**Workers Paid (`$5.00/month` minimum) + Durable Objects pricing:**

| Meter | Included / Month | Overage Rate |
| --- | --- | --- |
| Workers Requests | 10,000,000 | $0.30 / million |
| Workers CPU Time | 30,000,000 CPU-ms | $0.02 / million CPU-ms |
| Durable Objects Requests (HTTP, RPC sessions, alarms) | 1,000,000 | $0.15 / million |
| Durable Objects Compute Duration (billed at **128 MB = 0.125 GB** per active DO) | 400,000 GB-s | $12.50 / million GB-s |
| Durable Objects SQLite Storage | 5 GB / 25B rows read / 50M rows written | $0.20/GB-mo; $0.001/M read; $1.00/M written |

*Note: Idle DOs eligible for hibernation incur zero duration billing; non-hibernateable idle DOs remain in memory **70–140 s** before eviction. Outbound `fetch()` calls carry no separate per-request charge.*

**Worked example:** `1,000 iter/s × 1 req/iter` for **2 minutes (120 s)** across **3 regions** (120,000 outbound requests; `7` Runners/region = **21 Runner DOs + 1 Coordinator DO = 22 DOs**, CLI polling every 2 s):

- **Workers Requests / CPU:** ~62 requests (`POST` + 60 `GET`s + final `GET`), ~100 CPU-ms (**estimate (unmeasured)**) → negligible ($0.00002 overage).
- **DO Requests:** Coordinator ~122 (62 RPCs + 60 watchdog alarms) + Runners ~1,554 (21 `start` + `21 × 12 = 252` slice alarms + `21 × 60 = 1,260` status pulls + 21 `stop`) = **~1,676 DO requests** (0.17% of included; $0.00025 overage).
- **DO Duration:**
  - Active: `22 DOs × 120 s × 0.125 GB =` **330 GB-s** (0.08% of included; **$0.0041** overage).
  - Worst-case including 140 s non-hibernateable idle tail: `22 × (120 + 140) × 0.125 =` **715 GB-s** (0.18% of included; **$0.0089** overage).
- **DO SQLite Storage:** < 100 metadata rows written, < 1 KB (**estimate (unmeasured)**) → **$0.00**.
- **Total:** **$0.00 incremental** within the $5/month included allowance (~560 such runs/month fit in the 400,000 GB-s quota), or **~$0.004–$0.009 per run** at marginal overage rates (dominated by DO duration).

## 8. AWS Lambda

With `--on lambda`, there is no coordinator in the cloud. The CLI invokes one function for each runner and waits for its answer, so the function needs no address, no storage and no permissions.

- A test is cut into parts of 5 seconds. Each part is invoked 1.5 seconds early and waits for its start, so that the way to the region does not delay it. Two parts overlap, so the CLI starts two instances for each runner before the test. A long invocation would go on after the CLI is gone; a part ends the load within seconds.
- Before the test, the CLI asks each function for its time and corrects the difference between the two clocks. All runners follow one schedule: a part sends exactly the iterations that are due in its 5 seconds, so none is sent twice or left out between two parts.
- An iteration belongs to the part in which it starts. The function answers when its iterations have ended, so slow responses are in the result.
- A function has 1,769 MB of memory, which is one vCPU, and at most 500 requests in flight, half of the files it can open.

## References

- [Cloudflare Workers Limits](https://developers.cloudflare.com/workers/platform/limits/)
- [Cloudflare Workers Pricing](https://developers.cloudflare.com/workers/platform/pricing/)
- [Cloudflare Workers Security Model](https://developers.cloudflare.com/workers/reference/security-model/)
- [Cloudflare Workers Performance & Timers](https://developers.cloudflare.com/workers/runtime-apis/performance/)
- [Cloudflare Workers `scheduler.wait()`](https://developers.cloudflare.com/workers/runtime-apis/scheduler/)
- [Durable Objects Limits](https://developers.cloudflare.com/durable-objects/platform/limits/)
- [Durable Objects Pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)
- [Durable Objects Data Location (`locationHint`)](https://developers.cloudflare.com/durable-objects/reference/data-location/)
- [Durable Objects Alarms API](https://developers.cloudflare.com/durable-objects/api/alarms/)
- [Lifecycle of a Durable Object](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/)
- [Durable Objects Best Practices](https://developers.cloudflare.com/durable-objects/best-practices/)
- [`workerd` `io-context.c++` (`topUpActor`)](https://github.com/cloudflare/workerd/blob/main/src/workerd/io/io-context.c%2B%2B) and [`limit-enforcer.h`](https://github.com/cloudflare/workerd/blob/main/src/workerd/io/limit-enforcer.h)

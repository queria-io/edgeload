# edgeload

**edgeload** (`eload`) is an open-source distributed load-testing tool that runs on Cloudflare Workers and Durable Objects, deployed directly to your own Cloudflare account. You write a scenario as a JavaScript module that exports `options` and a `default` async function, bundle and deploy it with one command, and drive traffic from multiple regions while the CLI collects merged latency percentiles (`p50`/`p90`/`p95`/`p99`), throughput, and error breakdowns in real time.

## Quick Start

Requirements: Node.js 20+, a Cloudflare account on the **Workers Paid** plan (Workers Free limits are too low for load generation), and Wrangler authentication (`npx wrangler login` or `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`).

1. Initialize a project in the current directory (or pass a directory path):

   ```sh
   npx edgeload init
   ```

   This creates `edgeload.json`, a starter `scenario.js`, and your personal verification token at `.edgeload/verify-token`. The CLI adds `.edgeload/` to `.gitignore`.

2. Edit `edgeload.json` to set your Worker name and target hostnames:

   ```json
   {
     "name": "edgeload",
     "hosts": ["api.example.com"]
   }
   ```

   And edit `scenario.js` with your test options and requests.

3. Verify target ownership, bundle the Worker, and deploy it to your account:

   ```sh
   eload deploy
   ```

   You can pass an explicit scenario path (`eload deploy path/to/scenario.js`). If you cloned a project, `eload deploy` generates your own verification token in `.edgeload/verify-token` and prints the proof to publish for any unverified host. On the first successful deploy, `eload` creates a separate bearer token, saves it as the `EDGELOAD_TOKEN` Worker secret, and stores the Worker URL and bearer token in `.edgeload/credentials.json` (`0600`).

4. Run the test:

   ```sh
   eload run
   ```

   Override bundled scenario options or output raw JSON:

   ```sh
   eload run --rate 500 --duration 1m --region weur --region apac
   eload run --json
   ```

   Press `Ctrl+C` at any time to stop all Runners cleanly (`DELETE /runs/:id`). Exit codes: `0` when the run completes (`done`), `1` when aborted or stopped early, `2` on CLI error.

## Scenario Format

A scenario is a JavaScript module that exports `options` and a `default` async function:

```js
export const options = {
  rate: 1000,
  duration: "2m",
  abortOnErrorRate: 0.05,
  regions: ["wnam", "weur", "apac"],
  timeout: "10s",
};

export default async (http) => {
  await http.get("https://api.example.com/v1/x?q=1");
};
```

### Options

| Option | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `rate` | `number` | Yes | — | Scenario iterations started per second, summed across all regions. |
| `duration` | `string` | Yes | — | Test length as a positive integer with `s`, `m`, or `h` (e.g. `"30s"`, `"2m"`, `"1h"`). |
| `abortOnErrorRate` | `number` | No | — | Stop all Runners when `errors / requests` exceeds this ratio (`0`..`1`, checked once at least 100 requests complete). |
| `regions` | `Region[]` | No | `["wnam", "weur", "apac"]` | Durable Object `locationHint` regions: `wnam`, `enam`, `sam`, `weur`, `eeur`, `apac`, `oc`, `afr`, `me`. |
| `timeout` | `string` | No | `"30s"` | Per-request timeout (e.g. `"10s"`). |

### `http` API

The `default` function receives an `http` client whose requests are timed and counted automatically:

- `http.get(url, init?)` — sends a `GET` request and returns `Promise<Response>`.
- `http.post(url, body?, init?)` — sends a `POST` request and returns `Promise<Response>`.
- `http.request(method, url, init?)` — sends a request with the given HTTP method and returns `Promise<Response>`.

Requests to hosts outside the verified `ALLOWED_HOSTS` list fail with error kind `host_not_allowed`. Other recorded error kinds are `status_5xx`, `status_4xx`, `timeout`, `network`, and `script_error`.

## How It Works

- **Coordinator Durable Object**: Each run creates a dedicated Coordinator DO (`POST /runs`). It shards `options.rate` across the requested regions, starts Runner DOs, pulls Runner snapshots on `GET /runs/:id` and on a 2-second watchdog alarm, merges latencies and counters into a single `RunStatus`, enforces `duration` and `abortOnErrorRate`, and broadcasts `stop()` when the run finishes, aborts, or receives `DELETE /runs/:id`.
- **Runner Durable Objects & `locationHint`**: Each region runs `N = max(1, ceil(regionRate / 50))` Runners (at most 50 iterations/second per Runner). Runs use fresh run-scoped IDs (`${runId}:${region}:${i}`) with `{ locationHint: region }` because Cloudflare evaluates `locationHint` only when a Durable Object is first created.
- **Pacing & concurrency**: Each Runner executes in chained 10-second `alarm()` slices so Cloudflare subrequest and CPU budgets reset cleanly across long runs. Inside each slice, 100 ms `scheduler.wait()` ticks launch iterations using a fractional token accumulator. Concurrent in-flight iterations are capped at **6** per Runner (matching Cloudflare's 6 simultaneous outbound connection limit); when all 6 slots are busy, excess iterations are counted as `droppedIterations` instead of queueing.
- **Metrics**: Each Runner records latencies in a fixed-bucket geometric histogram that merges losslessly across Runners to produce exact `min`/`mean`/`max` and approximate `p50`/`p90`/`p95`/`p99`.

See [docs/design.md](docs/design.md) for architecture details and Cloudflare platform limit analysis.

## Target Verification

Before bundling or deploying, `eload deploy` verifies every hostname in `edgeload.json` (`hosts`) and writes the verified list into the Worker's `ALLOWED_HOSTS` environment variable. Empty names, `localhost` (`*.localhost`), and IP literals are always rejected.

The `.well-known` and DNS proofs use your personal token from the gitignored `.edgeload/verify-token` file. A fresh clone gets a new token. Publish a proof for that token unless the target is covered by a verified Cloudflare zone in your account.

Each host passes if any of the following holds, checked in order:

1. **Cloudflare account zone**: When `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` are set in your environment, `eload` lists active zones for that account (`GET /client/v4/zones?account.id=...`) and allows exact zone names and subdomains.
2. **`.well-known` HTTP file**: Serve your token from `.edgeload/verify-token` as plain text (whitespace trimmed) at:
   ```text
   https://<host>/.well-known/edgeload-<verifyToken>.txt
   ```
   The endpoint must return HTTP `200` on a single request without redirecting.
3. **DNS TXT record**: Publish a TXT record at `_edgeload.<host>` containing:
   ```text
   edgeload-verify=<verifyToken>
   ```
   `eload` verifies it over DNS over HTTPS (`https://cloudflare-dns.com/dns-query`).

## Cost Estimate

edgeload requires a Cloudflare **Workers Paid** plan ($5.00/month minimum). Outbound `fetch()` calls from Workers and Durable Objects carry no separate per-request charge; cost is driven primarily by Durable Object active duration.

Current reference pricing (from [docs/design.md](docs/design.md)):

| Meter | Included / Month | Overage Rate |
| --- | --- | --- |
| Workers Requests | 10,000,000 | $0.30 / million |
| Workers CPU Time | 30,000,000 CPU-ms | $0.02 / million CPU-ms |
| Durable Objects Requests | 1,000,000 | $0.15 / million |
| Durable Objects Duration (128 MB = 0.125 GB/DO) | 400,000 GB-s | $12.50 / million GB-s |
| Durable Objects SQLite Storage | 5 GB / 25B reads / 50M writes | $0.20/GB-mo; $0.001/M read; $1.00/M write |

**Worked example** — `1,000 iter/s × 1 req/iter` for **2 minutes (120 s)** across **3 regions** (120,000 outbound requests; 21 Runner DOs + 1 Coordinator DO = 22 DOs):

- **Workers Requests / CPU**: ~62 requests, ~100 CPU-ms (negligible)
- **Durable Objects Requests**: ~1,676 requests (~0.17% of included quota)
- **Durable Objects Duration**: **330 GB-s** active, or **715 GB-s** worst-case including a 140 s non-hibernateable idle tail (~0.18% of included quota)
- **Estimated total**: **$0.00 incremental** inside the $5/month allowance (~560 such runs/month fit in 400,000 GB-s), or **~$0.004–$0.009 per run** at marginal overage rates.

Cloudflare prices and included allowances may change; verify current rates on the [Cloudflare Workers Pricing](https://developers.cloudflare.com/workers/platform/pricing/) and [Durable Objects Pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) pages.

## Limitations

- **Cloudflare-hosted targets see optimistic latency**: When the target itself is hosted on or proxied through Cloudflare, traffic stays inside Cloudflare's network instead of traversing the public internet. Latency numbers will be lower than what external users observe.
- **Regions are hints, not guarantees**: `locationHint` is best-effort placement rather than a strict geographic or compliance guarantee. Some hints (`sam`, `afr`, `me`) currently fall back to nearby supported data centers.
- **Per-Runner rate and concurrency caps**: Each Runner is capped at 50 iter/s and 6 concurrent in-flight iterations. Targets with slow TTFB (>100–120 ms) can saturate Runners and produce `droppedIterations`; reduce `rate` or distribute across more regions if you see drops.
- **The target fence is an accident guard, not a security boundary**: Verification helps prevent accidental load tests against mistyped or unintended domains. Because you deploy the Worker to your own Cloudflare account and control its code and environment variables, the fence is not a tamper-proof access control.

## Responsible Use

Only load-test systems that you own or have explicit authorization to test. Because edgeload runs inside your own Cloudflare account, you are solely responsible for all traffic you generate and any resulting impact or charges. Do not use edgeload for denial-of-service (DoS/DDoS) attacks or unauthorized stress testing.

Usage must comply with Cloudflare's [Terms of Use](https://www.cloudflare.com/terms/) and [Abuse Policies](https://www.cloudflare.com/abuse/policy/).

## License

[MIT](LICENSE)

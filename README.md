# edgeload

edgeload is an open-source load-testing tool. Give it a URL and it sends requests from several regions at once, using Cloudflare Workers and Durable Objects in your own Cloudflare account. There are no servers to set up.

## Quick Start

You need Node.js 22.19+, a Cloudflare account on the **Workers Paid** plan (the Workers Free limits are too low for load testing), and a host you own.

```sh
npx edgeload https://api.example.com/v1/x
```

This sends 10 requests per second for 10 seconds from North America, Europe and Asia. While it runs, the terminal shows the progress, the throughput and the response times. At the end, you get the results for each region:

```
https://api.example.com/v1/x

region  requests  req/s  p50  p90  p95  p99  max  errors
wnam          33    3.3   68   92  101  118  118       0
weur          33    3.3   31   39   42   44   44       0
apac          34    3.4   57   77   80   96   96       0
total        100   10.0   48   82   92  101  118       0
(response times in ms)

Response time
   24 ms   3  ■■■■
   36 ms  31  ■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■
   54 ms  22  ■■■■■■■■■■■■■■■■■■■■■■■■■■■■
   81 ms  30  ■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■
  118 ms  14  ■■■■■■■■■■■■■■■■■■
```

Change the rate, the length and the regions with flags:

```sh
npx edgeload https://api.example.com/v1/x --rate 1000 --duration 1m --region weur --region apac
```

Add headers with `-H`, for example for an API key. They are sent with the run and not saved:

```sh
npx edgeload https://api.example.com/v1/x -H "Authorization: Bearer $API_TOKEN"
```

The first run needs access to your Cloudflare account. It uses `CLOUDFLARE_API_TOKEN` if set, otherwise the login of [Wrangler](https://developers.cloudflare.com/workers/wrangler/), and opens the browser if you are not logged in. Wrangler is a download of more than 100 MB if it is not on your computer yet, so a token makes the first run faster. The run then checks that you own the host (see [Target Verification](#target-verification)) and deploys a Worker named `edgeload-url` to your account. Testing the same URL again does not deploy again. The files are in `~/.edgeload/url`. When you no longer need the Worker, delete it:

```sh
npx edgeload delete --config ~/.edgeload/url/edgeload.config.js
```

## Share the Results

When a run ends, the CLI prints a link to its result page. The page is served by the Worker in your account, so there is nothing else to host:

```sh
npx edgeload https://api.example.com/v1/x --note "added an index"
```

The page shows the response times during the test, by region and as a chart. It compares them with the previous run that had the same rate, duration and regions, and lists the latest 100 runs of the same test with their `--note`. Runs belong to the same test when they have the same URL or scenario name.

- For AI agents, the same link returns Markdown when they ask for it (`Accept: text/markdown`), or with `.md` at the end. `.json` returns the data.
- When you [run several scenarios](#write-a-config), you get one link that lists all of them.
- Anyone with the link can see the page and the other runs of the same test. The link cannot be guessed, and it cannot be used to start a run. To require a login, put [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/) in front of `/r/*`.
- To keep a copy, save the page in your browser. It has no scripts or external files.
- The Worker keeps the latest 1,000 results. Deleting the Worker deletes them, but not the [files](#query-the-results).

## Use It with an AI Agent

The [skill](skills/edgeload/SKILL.md) tells coding agents how to write scenarios, run them safely and read the results:

```sh
npx skills add queria-io/edgeload
```

## Query the Results

Each run is also saved as a JSON file in `results/`, next to your config (for a URL, in `~/.edgeload/url/results`). The files need no server, and you can commit them. For example, [DuckDB](https://duckdb.org/) reads them as one table:

```sql
SELECT title, note, status.total.latencyMs.p95 AS p95
FROM 'results/*.json'
ORDER BY status.startedAt;
```

A file has the URL or the scenario name, your note, the settings and the numbers. It has no headers, response bodies or secrets, but check that the URL and the note have none before you share it.

## Write a Config

To send several requests in order, use an API key or keep your settings, write a config. In CI, log in by setting `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.

1. Create `edgeload.config.ts` in the current directory with the URL to test (a directory path can come before it):

   ```sh
   npx edgeload init https://api.example.com/v1/x
   ```

   This also creates your personal verification token at `.edgeload/verify-token` and adds `.edgeload/` to `.gitignore`.

2. List your scenarios. For one GET request, give its `url`. For anything else, write the steps in `run`:

   ```ts
   import { defineConfig } from "edgeload";

   export default defineConfig({
     scenarios: {
       search: { url: "https://api.example.com/search?q=a", rate: 100, duration: "1m" },
       checkout: {
         rate: 20,
         duration: "2m",
         run: async (http) => {
           await http.get("https://api.example.com/cart");
           await http.post("https://api.example.com/checkout");
         },
       },
     },
   });
   ```

   The CLI understands TypeScript and `import` without any setup. Install `edgeload` in the project (`npm install -D edgeload`) if you want your editor to complete and check the config. The config also runs inside the Worker, so it cannot use Node.js modules or `process.env`.

3. Run the scenarios. The first run, and any run after you change the config or a secret, verifies the hosts and deploys the Worker first:

   ```sh
   npx edgeload run            # all of them, from top to bottom
   npx edgeload run checkout   # only these
   npx edgeload run --rate 500 --duration 1m --region weur --region apac
   npx edgeload run --json
   ```

   At the end you get one table and one link to share:

   ```
   scenario  result  requests  req/s  p50  p95   errors
   search    ok         6,000  100.0   41  120    0.00%
   checkout  failed     4,800   40.0   12   30  100.00%
   (response times in ms)
   ```

   When one scenario fails, the others still run. `Ctrl+C` stops the current one and does not start the rest. If the CLI loses its connection to the Worker, the test still ends at `duration`.

   Flags such as `--rate` apply to every scenario of the command. With `--json`, each run is one line of JSON. Exit codes: `0` when every run completes, `1` when one is aborted or stopped early when all of its requests failed or when it does not meet `pass`, `2` on an error of the CLI.

4. When you no longer need it, delete the Worker from your account:

   ```sh
   npx edgeload delete
   ```

A new version of the Worker takes a while to reach every region. A test starts once all of its regions have it, and fails if a region sent nothing.

`edgeload deploy` only verifies and deploys. It uses the account set in `accountId` or `CLOUDFLARE_ACCOUNT_ID`, otherwise the one that has the zone of your hosts. The first deploy creates a bearer token, uploads it as the `EDGELOAD_TOKEN` Worker secret and stores it with the Worker URL in `.edgeload/credentials.json` (`0600`). If you cloned a project, your own verification token is generated, and the proof to publish is printed for any unverified host.

To keep the command around, install it with `npm install -g edgeload`. `eload` is a shorter name for the same command.

## Configuration

The CLI reads the nearest `edgeload.config.ts` (or `.js`, `.mts`, `.mjs`) from the current directory up, or the file given with `--config`.

| Key | Required | Description |
| --- | --- | --- |
| `scenarios` | Yes | The scenarios by name. They run in this order. |
| `name` | No | Worker name. Default: `edgeload`. |
| `hosts` | With `run` | Hostnames that `run` may send requests to. The host of each `url` is added. |
| `accountId` | No | Cloudflare account to deploy to. Set it if your login can access several accounts; otherwise deploys from CI and scripts stop. Default: `CLOUDFLARE_ACCOUNT_ID`. |
| `secrets` | No | Names of environment variables to pass to `run` and `headers`, such as API keys. |
| `setup` | No | Function that runs on your computer before each scenario, for example to log in. |

### API Keys and Logins

`edgeload` reads the values of `secrets` from your environment, uploads them as Worker secrets and passes them to `headers`, and to `run` as its second argument. The values are not saved in your project:

```ts
export default defineConfig({
  secrets: ["API_KEY"],
  scenarios: {
    items: {
      rate: 100,
      duration: "1m",
      url: "https://api.example.com/items",
      headers: ({ API_KEY }) => ({ Authorization: `Bearer ${API_KEY}` }),
    },
  },
});
```

```sh
API_KEY=... npx edgeload run
```

If you have to log in to get a token, do it in `setup`. It runs on your computer before each scenario, so its requests are not measured and can go to any host, such as an identity provider. `run` and `headers` get what it returns:

```ts
export default defineConfig({
  hosts: ["api.example.com"],
  setup: async (env) => {
    const response = await fetch("https://login.example.com/oauth/token", {
      method: "POST",
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: env.CLIENT_ID ?? "", client_secret: env.CLIENT_SECRET ?? "" }),
    });
    if (!response.ok) throw new Error(`Login failed: HTTP ${response.status}`);
    return { token: (await response.json()).access_token };
  },
  scenarios: {
    orders: {
      rate: 100,
      duration: "1m",
      run: async (http, { token }) => {
        await http.get("https://api.example.com/orders", { headers: { Authorization: `Bearer ${token}` } });
      },
    },
  },
});
```

The returned values are sent to your Worker, kept while the run lasts, and are not part of the results. They must be valid as JSON. To test with several users, return a list of tokens and pick one in `run`. The token has to last for the whole `duration`.

### Scenario Options

| Option | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `url` | `string` | This or `run` | — | Send one GET request to this URL per iteration. |
| `headers` | `object` or `(values) => object` | No | — | Headers to send to `url`. |
| `run` | `(http, values) => Promise` | This or `url` | — | The steps of one iteration. |
| `rate` | `number` | Yes, or `stages` | — | Iterations started per second, summed across all regions. |
| `duration` | `string` | Yes, or `stages` | — | Test length as a positive integer with `s`, `m`, or `h` (e.g. `"30s"`, `"2m"`, `"1h"`). |
| `stages` | `{ rate, duration }[]` | No | — | Stages that run one after another, in place of `rate` and `duration`. |
| `pass` | `object` | No | — | What the run must meet: `p50`, `p90`, `p95`, `p99` and `max` as `"500ms"`, and `errorRate` from `0` to `1`. |
| `abortOnErrorRate` | `number` | No | — | Stop all Runners when `errors / requests` exceeds this ratio (`0`..`1`, checked once at least 100 requests complete). |
| `regions` | `Region[]` | No | `["wnam", "weur", "apac"]` | Durable Object `locationHint` regions: `wnam`, `enam`, `sam`, `weur`, `eeur`, `apac`, `oc`, `afr`, `me`. |
| `timeout` | `string` | No | `"30s"` | Per-request timeout (e.g. `"10s"`). |
| `ratePerRunner` | `number` | No | `50` | Most iterations one Runner starts per second (up to 50). Lower it for slow targets, so that more Runners share the rate. |

To find the rate at which responses slow down, raise it in steps. To fail the command when a run is too slow, for example in CI, set `pass`:

```ts
search: {
  url: "https://api.example.com/search?q=a",
  stages: [
    { rate: 10, duration: "30s" },
    { rate: 100, duration: "1m" },
    { rate: 500, duration: "1m" },
  ],
  pass: { p95: "500ms", errorRate: 0.01 },
},
```

`pass` applies to the whole run, checked at its end. `--rate` and `--duration` together replace the stages.

### Pauses

To behave like a user who reads a page, pause between the requests:

```ts
import { defineConfig, wait } from "edgeload";

// In a scenario
run: async (http) => {
  await http.get("https://api.example.com/items");
  await wait(1_000 + Math.random() * 29_000);
  await http.get("https://api.example.com/items/1");
},
```

Pauses do not use up the requests a Runner can have in flight, so they need no extra Runners. An iteration that is in a pause when `duration` ends does not go on. Add a last stage with a low rate if they should finish.

### `http` API

`run` receives an `http` client whose requests are timed and counted automatically:

- `http.get(url, init?)` — sends a `GET` request and returns `Promise<Response>`.
- `http.post(url, body?, init?)` — sends a `POST` request and returns `Promise<Response>`.
- `http.request(method, url, init?)` — sends a request with the given HTTP method and returns `Promise<Response>`.

Requests to hosts outside the verified `ALLOWED_HOSTS` list fail with error kind `host_not_allowed`. Other recorded error kinds are `status_5xx`, `status_4xx`, `timeout`, `network`, and `script_error`.

## How It Works

### Coordinator

Each run (`POST /runs`) gets its own Coordinator Durable Object. It splits `options.rate` across the regions, starts the Runners, and collects their results on every `GET /runs/:id` and every 2 seconds. It adds the results up into one `RunStatus`. It ends the load when `duration` ends, and stops the Runners when `abortOnErrorRate` is exceeded, or when it receives `DELETE /runs/:id`.

### Runners

Each region runs `N = max(1, ceil(regionRate / ratePerRunner))` Runners, so a Runner starts at most `ratePerRunner` (50 by default) iterations per second. Every run creates new Runners with new IDs (`${runId}:${region}:${i}`), because Cloudflare only looks at `locationHint` when a Durable Object is first created.

A Runner works in 10-second slices, each started by an `alarm()`, so that long runs stay within Cloudflare's subrequest and CPU limits. Within a slice, it starts iterations every 100 ms. It has at most 6 requests in flight, because Cloudflare allows 6 simultaneous outbound connections. A pause inside `run` does not count. When all 6 are busy, further iterations are not queued. They are skipped and counted as `droppedIterations`.

When `duration` ends, no request starts any more, and the run waits for the responses still due, up to `timeout`. Slow responses are therefore part of the result. A Runner saves its counts every 2 seconds. If Cloudflare restarts it, the run goes on, and the result says that a restart happened. No request is sent twice.

### Metrics

Each Runner records latencies in a histogram with fixed buckets, so histograms from different Runners can be added together. `min`, `mean` and `max` are exact; `p50`, `p90`, `p95` and `p99` are approximate.

See [docs/design.md](docs/design.md) for the architecture and the Cloudflare limits behind these numbers.

## Target Verification

Before bundling or deploying, `edgeload deploy` verifies every hostname in the config and writes the verified list into the Worker's `ALLOWED_HOSTS` environment variable. Empty names, `localhost` (`*.localhost`), and IP literals are always rejected.

The `.well-known` and DNS proofs use your personal token from the gitignored `.edgeload/verify-token` file. A fresh clone gets a new token. You need to publish a proof for that token unless the target is in a Cloudflare zone in your account.

A host passes if any of these is true. They are checked in this order:

1. **Cloudflare account zone**: `edgeload` lists the active zones your Cloudflare login can access (`GET /client/v4/zones`) and allows exact zone names and subdomains. It uses `CLOUDFLARE_API_TOKEN` if set, otherwise the login saved by `wrangler login`. If `accountId` or `CLOUDFLARE_ACCOUNT_ID` is set, only zones in that account count.
2. **`.well-known` HTTP file**: Serve your token from `.edgeload/verify-token` as plain text (whitespace trimmed) at:
   ```text
   https://<host>/.well-known/edgeload-<verifyToken>.txt
   ```
   The endpoint must return HTTP `200` on a single request without redirecting.
3. **DNS TXT record**: Publish a TXT record at `_edgeload.<host>` containing:
   ```text
   edgeload-verify=<verifyToken>
   ```
   `edgeload` verifies it over DNS over HTTPS (`https://cloudflare-dns.com/dns-query`).

## Cost Estimate

edgeload requires a Cloudflare **Workers Paid** plan ($5.00/month minimum). Cloudflare does not charge per outbound `fetch()` call from Workers and Durable Objects. Most of the cost is the time Durable Objects are active.

Current reference pricing (from [docs/design.md](docs/design.md)):

| Meter | Included / Month | Overage Rate |
| --- | --- | --- |
| Workers Requests | 10,000,000 | $0.30 / million |
| Workers CPU Time | 30,000,000 CPU-ms | $0.02 / million CPU-ms |
| Durable Objects Requests | 1,000,000 | $0.15 / million |
| Durable Objects Duration (128 MB = 0.125 GB/DO) | 400,000 GB-s | $12.50 / million GB-s |
| Durable Objects SQLite Storage | 5 GB / 25B reads / 50M writes | $0.20/GB-mo; $0.001/M read; $1.00/M write |

For example, a test that sends 1,000 requests per second for 2 minutes across 3 regions makes 120,000 requests and uses 22 Durable Objects (21 Runners and 1 Coordinator):

| Meter | Used |
| --- | --- |
| Workers Requests | about 62 |
| Workers CPU Time | about 100 CPU-ms |
| Durable Objects Requests | about 1,676 (0.17% of the included amount) |
| Durable Objects Duration | 330 GB-s, or up to 715 GB-s if the objects stay in memory for 140 seconds after the run (0.18% of the included amount) |

That fits in the $5 monthly plan, which covers about 560 such runs a month. Beyond the included amount, each run costs about $0.004–$0.009.

Cloudflare may change these prices. Check the current ones on the [Cloudflare Workers Pricing](https://developers.cloudflare.com/workers/platform/pricing/) and [Durable Objects Pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) pages.

## Limitations

- Latency looks better than it is for targets on Cloudflare. If the target is hosted on Cloudflare or behind its proxy, the traffic never leaves Cloudflare's network, so the numbers are lower than what your users see.
- Cloudflare may not run a test in the region you ask for. `locationHint` is only a hint, and `sam`, `afr` and `me` currently fall back to nearby data centers.
- Each Runner is limited to 50 iterations per second and 6 requests in flight. If the target takes longer than about 100–120 ms to respond, Runners can fall behind, and the iterations they skip are counted as `droppedIterations`. If there are any, `edgeload run` suggests what to change. You can lower `ratePerRunner` (`--rate-per-runner`): a Runner keeps up with about 6 ÷ the response time in seconds, so 5 per second suits a target that takes 1 second. More Runners use more Durable Object time.
- Target verification is there to catch mistakes, such as a mistyped hostname. It is not a security control: the Worker runs in your account, so you could change its code or environment variables to get around it.

## Responsible Use

Only test systems that you own or have permission to test. The traffic comes from your own Cloudflare account, so you are responsible for it, for its effects and for any charges. Do not use edgeload for denial-of-service (DoS/DDoS) attacks.

You must also follow Cloudflare's [Terms of Use](https://www.cloudflare.com/terms/) and [Abuse Policies](https://www.cloudflare.com/abuse/policy/).

## License

[MIT](LICENSE)

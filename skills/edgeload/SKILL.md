---
name: edgeload
description: Load test an HTTP API or website with the edgeload CLI, from this computer or from several regions, read the result, and compare runs. Use when the user asks for a load test, a stress test, the response time under load, or how many requests per second something can take.
---

# Load testing with edgeload

edgeload sends requests from this computer. With `--on cloudflare` or `--on lambda`, it sends them from several regions, with Cloudflare Workers or AWS Lambda in the user's own account.

## Before a run

- Load costs money and can slow down the target for its real users. Agree with the user on the target, the rate and the duration first, unless they gave them. Start low, such as 10 requests per second for 10 seconds.
- Prefer a staging environment. Do not send requests that create, change or delete data unless the user asked for it.
- Only test hosts that the user owns or may test.
- Use `--on` only when the user asks for it: it needs a Cloudflare account on the Workers Paid plan or an AWS account, and the first run creates a Worker, or functions and an IAM role, in that account. Add `--yes` only after the user has agreed to that.

## One URL

```sh
npx edgeload https://api.example.com/items -q 10 -z 10s --note "before the index"
npx edgeload https://api.example.com/items -H "Authorization: Bearer $API_TOKEN"
```

## Scenarios

Write `edgeload.config.ts` (`npx edgeload init <url>` creates one):

```ts
import { defineConfig, wait } from "edgeload";

export default defineConfig({
  name: "search-api",         // the runs are kept together in results/search-api/
  hosts: ["api.example.com"], // needed for run; the host of each url is added
  secrets: ["API_KEY"],       // environment variables, passed to run and headers
  scenarios: {
    list: {
      url: "https://api.example.com/items",
      headers: ({ API_KEY }) => ({ Authorization: `Bearer ${API_KEY}` }),
      check: async (res) => (await res.json()).items.length > 0,
      stages: [{ rate: 10, rampTo: 100, duration: "30s" }, { rate: 100, duration: "1m" }],
      pass: { p95: "500ms", errorRate: 0.01 },
    },
    browse: {
      rate: 20,
      duration: "1m",
      run: async (http) => {
        await http.get("https://api.example.com/items");
        await wait(2_000);
        await http.get("https://api.example.com/items/1");
      },
    },
  },
});
```

```sh
npx edgeload run              # all scenarios, one after another
npx edgeload run list --json  # one scenario, the result as JSON
npx edgeload report --last 2  # the report of the last 2 tests, without sending requests
```

- `rate` is iterations started per second over all regions, not a number of users.
- With `--on`, `run` runs in a Worker or a Lambda function: use no Node.js modules and no `process.env` in it. Use `secrets` for keys, and `setup` for a login. `setup` runs on the user's computer before each scenario, and `run` and `headers` get what it returns.
- `rampTo` raises the load evenly from `rate` over `duration`. Use it to find the load at which the response times start to rise.
- `check` returns `false` for a wrong response, which counts as the error `check_failed`. In `run`, pass it with the request: `http.get(url, { check })`.
- Response times are also shown for each endpoint. IDs in the path become `{id}`. Set `{ name: "GET /users/{user}" }` on a request to group other paths.
- For a report in another language or format, set `report: "./report.ts"` in the config and export `defineReport({ report, comment, slack })` from that file: functions that get `{ name, latest, runs, missing }` and return a string. Items of `latest` have `scenario`, `result`, `reason`, `load`, `latencyMs.p95`, `errorRate`, `requests` and `previous`. Check it with `npx edgeload report --last 1`.
- Never write a key or token in the config, in `--note` or in `--label`.

## Read the result

- Exit code: `0` passed, `1` a run failed its `pass` criteria, ended early, or had no successful request, `2` the command itself failed.
- Read `npx edgeload report --last 1`: the numbers, the difference from the run before with the same settings, each region and endpoint, and the course of the test. `--csv` and `--json` print the data.
- The files are `report.md` and `runs.jsonl` in `results/<name>/` next to the config. For a URL, use `npx edgeload report <url>`. Nothing is uploaded, unless you add `--send slack`, `--send github` (a comment on the pull request) or `--send datadog`. Others see what is sent, so add it only when the user asks.

Check these before you draw a conclusion:

1. `droppedIterations` above 0: the target got less load than set. Lower the rate, or with `--on` lower `ratePerRunner`, and run again.
2. `errors`: look at the kinds. `status_4xx` for every request is often a missing login or a rate limit, not a slow server.
3. `restarts` above 0: some results are missing. Run again.
4. Compare only runs with the same settings, and repeat a run before you call a small difference an improvement.

## Improve and measure again

Run once with `--note "before"`, make one change, deploy the target, then run the same scenario with `--note "<the change>"`. Report p95, the error rate and the change from the previous run, with the path of the report.

After `--on`, tell the user what is still in their account and how to delete it: `npx edgeload delete --on cloudflare` or `npx edgeload delete --on lambda`. The files in `results/` stay.

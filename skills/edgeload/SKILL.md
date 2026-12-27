---
name: edgeload
description: Load test an HTTP API or website from several regions with the edgeload CLI, read the result, and compare runs. Use when the user asks for a load test, a stress test, the response time under load, or how many requests per second something can take.
---

# Load testing with edgeload

edgeload sends requests from Cloudflare Workers in the user's own account. It only sends to hosts the user has proven to own.

## Before a run

- Load costs money and can slow down the target for its real users. Agree with the user on the target, the rate and the duration first, unless they gave them. Start low, such as 10 requests per second for 10 seconds.
- Prefer a staging environment. Do not send requests that create, change or delete data unless the user asked for it.
- The user needs a Cloudflare account on the Workers Paid plan, and `wrangler login` or `CLOUDFLARE_API_TOKEN`. The first run deploys a Worker to that account. Tell the user.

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
  hosts: ["api.example.com"], // needed for run; the host of each url is added
  secrets: ["API_KEY"],       // environment variables, passed to run and headers
  scenarios: {
    list: {
      url: "https://api.example.com/items",
      headers: ({ API_KEY }) => ({ Authorization: `Bearer ${API_KEY}` }),
      stages: [{ rate: 10, duration: "30s" }, { rate: 100, duration: "1m" }],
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
```

- `rate` is iterations started per second over all regions, not a number of users.
- `run` runs in a Worker: no Node.js modules, no `process.env`. Use `secrets` for keys, and `setup` for a login. `setup` runs on the user's computer before each scenario, and `run` and `headers` get what it returns.
- Never write a key or token in the config or in `--note`.

## Read the result

- Exit code: `0` passed, `1` a run failed its `pass` criteria, ended early, or had no successful request, `2` the command itself failed.
- The `Results:` link returns Markdown with `.md` at the end: the numbers, the difference from the previous run with the same settings, each region and the course of the test. Anyone with the link can open it, so do not post it publicly without asking.
- Each run is saved in `results/*.json` next to the config. For a URL it is in `~/.edgeload/url/results/`.

Check these before you draw a conclusion:

1. `droppedIterations` above 0: the target got less load than set. Lower `ratePerRunner` and run again.
2. `errors`: look at the kinds. `status_4xx` for every request is often a missing login or a rate limit, not a slow server.
3. `restarts` above 0: some results are missing. Run again.
4. Compare only runs with the same settings, and repeat a run before you call a small difference an improvement.

## Improve and measure again

Run once with `--note "before"`, make one change, deploy the target, then run the same scenario with `--note "<the change>"`. Report p95, the error rate and the change from the previous run, with the link.

When the work is done, tell the user that the Worker is still in their account and how to delete it: `npx edgeload delete`. This also deletes the result pages; `results/*.json` stay.

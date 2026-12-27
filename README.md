# <picture><source media="(prefers-color-scheme: dark)" srcset="https://edgeload.udus.dev/wordmark-dark.svg"><img src="https://edgeload.udus.dev/wordmark-light.svg" alt="edgeload" height="48"></picture>

edgeload is an open-source tool for distributed load testing. Give it a URL and it sends requests from several regions at once, using Cloudflare Workers and Durable Objects in your own Cloudflare account. There are no servers to set up.

**[Documentation](https://edgeload.udus.dev)** · [日本語](https://edgeload.udus.dev/ja)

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

The first run logs in to Cloudflare, checks that you own the host and deploys a Worker to your account. When you no longer need the Worker, delete it:

```sh
npx edgeload delete --config ~/.edgeload/url/edgeload.config.js
```

## What You Can Do

- [Test several requests in order](https://edgeload.udus.dev/scenarios), raise the load in stages and set limits that a run must meet, in `edgeload.config.ts`
- [Test APIs that need a key or a login](https://edgeload.udus.dev/logins)
- [Share the results](https://edgeload.udus.dev/results) with a link, and query them as JSON files
- [Fail a build when responses get slower](https://edgeload.udus.dev/ci)
- [Let an AI agent write and run the tests](https://edgeload.udus.dev/ai-agents): `npx skills add udus122/edgeload`

See the [reference](https://edgeload.udus.dev/reference) for all commands and options, and [how it works](https://edgeload.udus.dev/how-it-works) for the regions, the limits and the cost.

## Responsible Use

Only test systems that you own or have permission to test. The traffic comes from your own Cloudflare account, so you are responsible for it, for its effects and for any charges. Do not use edgeload for denial-of-service (DoS/DDoS) attacks.

You must also follow Cloudflare's [Terms of Use](https://www.cloudflare.com/terms/) and [Abuse Policies](https://www.cloudflare.com/abuse/policy/).

## License

[MIT](LICENSE)

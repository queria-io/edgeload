# <picture><source media="(prefers-color-scheme: dark)" srcset="https://edgeload.udus.dev/wordmark-dark.svg"><img src="https://edgeload.udus.dev/wordmark-light.svg" alt="edgeload" height="48"></picture>

**Distributed load testing with one command, without setting up servers to send the load. Share the results on Slack or a pull request.**

edgeload is an open-source load testing tool. Give it a URL and it sends requests from your computer. With `--on`, the same test sends them from several regions at once (distributed load testing), using Cloudflare Workers or AWS Lambda in your own account.

**[Documentation](https://edgeload.udus.dev)** · [日本語](https://edgeload.udus.dev/ja)

## Quick Start

With Node.js 22.19+:

```sh
npx edgeload https://edgeload.udus.dev/
```

Without Node.js, on macOS or Linux:

```sh
brew install udus122/tap/edgeload
edgeload https://edgeload.udus.dev/
```

This sends 10 requests per second for 10 seconds from your computer to a site that anyone may use to try edgeload. To test your own, replace the URL; `http://localhost:3000/` works too. While it runs, the terminal shows the progress and the response times. At the end, it prints a summary such as this one:

```
https://edgeload.udus.dev/

region  requests  req/s  mean  p50  p75  p90  p95  p99  max  errors
local        100   10.0    25   24   27   31   38   52   61       0
(response times in ms)
```

Change the rate and the length with flags, and print all runs so far as a report:

```sh
npx edgeload https://api.example.com/v1/x --rate 100 --duration 1m
npx edgeload report https://api.example.com/v1/x
```

The results stay on your computer. Nothing is uploaded.

### From Several Regions

```sh
npx edgeload https://api.example.com/v1/x --on cloudflare --region weur --region apac
npx edgeload https://api.example.com/v1/x --on lambda --region ap-northeast-1
```

This needs a target with a public domain name, and a Cloudflare account on the **Workers Paid** plan or an AWS account. The first time, edgeload shows what it will create in your account and asks before it creates it. See [Distributed load testing](https://edgeload.udus.dev/cloud).

## What You Can Do

- [Test several requests in order](https://edgeload.udus.dev/scenarios) and [raise the load in stages](https://edgeload.udus.dev/load), in `edgeload.config.ts`
- [Test APIs that need a key or a login](https://edgeload.udus.dev/logins)
- [Read the results](https://edgeload.udus.dev/results) as a report of all runs in plain text, or pipe them to your own tools as Markdown, CSV or JSON Lines
- [Fail a build when responses get slower](https://edgeload.udus.dev/checks), also in [CI](https://edgeload.udus.dev/ci)
- [Let an AI agent write and run the tests](https://edgeload.udus.dev/ai-agents): `npx skills add udus122/edgeload`

See the [reference](https://edgeload.udus.dev/cli) for all commands and options, and [Measurement](https://edgeload.udus.dev/how-it-works) for the regions, the limits and the cost.

## Responsible Use

Only test systems that you own or have permission to test. You are responsible for the traffic, for its effects and for any charges. Do not use edgeload for denial-of-service (DoS/DDoS) attacks.

With `--on cloudflare`, you must also follow Cloudflare's [Terms of Use](https://www.cloudflare.com/terms/) and [Abuse Policies](https://www.cloudflare.com/abuse/policy/). With `--on lambda`, follow the [policies of AWS](https://aws.amazon.com/ec2/testing/).

## License

[MIT](LICENSE)

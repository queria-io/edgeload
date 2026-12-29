# <picture><source media="(prefers-color-scheme: dark)" srcset="https://edgeload.udus.dev/wordmark-dark.svg"><img src="https://edgeload.udus.dev/wordmark-light.svg" alt="edgeload" height="48"></picture>

**Distributed load testing with one command, without setting up servers to send the load.**

edgeload is an open-source load testing tool. Give it a URL and it sends requests from your computer. With `--on`, the same test sends them from several regions at once (distributed load testing), using Cloudflare Workers or AWS Lambda in your own account.

**[Documentation](https://edgeload.udus.dev)** · [日本語](https://edgeload.udus.dev/ja)

<picture><source media="(prefers-color-scheme: dark)" srcset="https://edgeload.udus.dev/intro-en-dark.png"><img src="https://edgeload.udus.dev/intro-en-light.png" alt="The terminal during a test from one computer, and a test that sends requests from Tokyo, N. Virginia and Ireland with the response times of each region"></picture>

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

This sends 10 requests per second for 10 seconds from your computer to a site that anyone may use to try edgeload. To test your own, replace the URL; `http://localhost:3000/` works too. While it runs, the terminal shows the progress and the response times. At the end, it prints a summary. This is a test with 50 requests per second for 6 seconds (`-q 50 -z 6s`):

<picture><source media="(prefers-color-scheme: dark)" srcset="https://edgeload.udus.dev/demo-dark.gif"><img src="https://edgeload.udus.dev/demo-light.gif" alt="A test in the terminal: the progress, the requests per second, the response times and their distribution, and the summary at the end"></picture>

Change the rate and the length with `-q` and `-z`, and print all runs so far:

```sh
npx edgeload https://api.example.com/v1/x -q 100 -z 1m
npx edgeload report https://api.example.com/v1/x --all
```

The results stay on your computer. Nothing is uploaded.

### From Several Regions

```sh
npx edgeload https://api.example.com/v1/x --on cloudflare --region weur --region apac
npx edgeload https://api.example.com/v1/x --on lambda --region ap-northeast-1
```

This needs a target with a public domain name, and a Cloudflare account on the **Workers Paid** plan or an AWS account. The first time, edgeload shows what it will create in your account and asks before it creates it. See [Distributed load testing](https://edgeload.udus.dev/cloud).

## What You Can Do

- [Write scenarios](https://edgeload.udus.dev/scenarios) in `edgeload.config.ts`, also [behind a login](https://edgeload.udus.dev/logins)
- [Find the limit with a rising load](https://edgeload.udus.dev/load), with the result of each stage, or [compare several loads](https://edgeload.udus.dev/compare) in one command
- [Set pass criteria](https://edgeload.udus.dev/checks) and [run in CI](https://edgeload.udus.dev/ci)
- [Pipe the results](https://edgeload.udus.dev/sharing) to a pull request, Slack, Datadog or a spreadsheet
- [Read the results](https://edgeload.udus.dev/results) as Markdown, CSV or JSON Lines, and [make your own reports](https://edgeload.udus.dev/reports) from the JSON
- [Measure response times by region](https://edgeload.udus.dev/regions) and [test hosts on a private network](https://edgeload.udus.dev/private-network)
- [Let an AI agent write and run the tests](https://edgeload.udus.dev/ai-agents): `npx skills add udus122/edgeload`

See the [reference](https://edgeload.udus.dev/cli) for all commands and options, and [How it works](https://edgeload.udus.dev/how-it-works) for the regions, the limits and the cost.

## Responsible Use

Only test systems that you own or have permission to test. You are responsible for the traffic, for its effects and for any charges. Do not use edgeload for denial-of-service (DoS/DDoS) attacks.

With `--on cloudflare`, you must also follow Cloudflare's [Terms of Use](https://www.cloudflare.com/terms/) and [Abuse Policies](https://www.cloudflare.com/abuse/policy/). With `--on lambda`, follow the [policies of AWS](https://aws.amazon.com/ec2/testing/).

## License

[MIT](LICENSE)

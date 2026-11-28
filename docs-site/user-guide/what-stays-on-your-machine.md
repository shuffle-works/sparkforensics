# What stays on your machine

The browser app parses your event log in a Web Worker on your machine. The
log's contents are never sent anywhere. The app page has a
Content-Security-Policy that limits the page's own requests (`fetch`,
WebSocket, beacon) to the origin that served it. The policy does not cover
the parse, zstd and layout workers or the docs iframe. A test does.

## Which modes contact the network

| Mode | Network use |
| --- | --- |
| Browser app, dropped or picked file | None beyond loading the app from the host that serves it. |
| **Try a sample run** | One request to the same host for the bundled sample log. |
| Docs panel | The panel is an iframe that loads pages from the same host's `/docs/`. |
| Local server (`sparkforensics-server`) | The browser talks only to the local server. When you fetch from a Spark History Server, the server makes that request, not the browser. The server listens on `127.0.0.1` only. |
| CLI and MCP tools with a log path | None. |
| CLI and MCP tools with a History Server URL | One request to that server for the event log. |

Links to other sites open only when you click them.

## Check it yourself

### Browser app

Open your browser's developer tools, load a log, and look at the Network tab:
every request goes to the page's own origin. The policy is the
`Content-Security-Policy` meta tag in the app's `index.html`. Its
`connect-src 'self'` directive makes the browser refuse `fetch`, WebSocket and
beacon requests to any other origin, and the console reports each refusal as a
policy violation.

The browser test `e2e/no-network.test.js` (`npm run test:e2e`) loads the
sample run and the docs panel, and fails on any request from the page, its
workers or the iframe to another origin.

### CLI and MCP tools

Run the CLI on a log path with the network disconnected. The analysis
completes and prints the same output as with the network on.

On Linux, `strace` shows whether the process asks the kernel for any
connection:

```bash
npm i -g sparkforensics-cli
strace -f -qq -e trace=connect,sendto -o net.log \
  sparkforensics-analyze path/to/eventlog > report.json
wc -l net.log
```

A log-path run writes nothing to `net.log`. Trace the installed command, not
`npx`: `npx` and `npm` make their own registry calls, which land in the trace.
Start the MCP tools the same way, with `sparkforensics-mcp` as the command.

The test suites run the same check on every change. The CLI and MCP suites
install the packed package, analyze a log path with every network call
recorded and rejected (`tests/helpers/deny-network.js`), and fail if the
process attempts one.

## Compared with hosted agents

A hosted Spark agent reads your run data in the provider's service. The
AWS Apache Spark agents for Amazon EMR and AWS Glue are one example. The facts
below come from the AWS documentation. Read the linked pages for the current
terms.

| Question | sparkforensics | AWS Apache Spark agents |
| --- | --- | --- |
| Where does analysis run? | On your machine: the browser tab, the CLI or the local MCP server. | In the Amazon SageMaker Unified Studio remote MCP server, which reads your job run data with short-lived credentials for your identity. A proxy on your machine signs the requests ([architecture](https://docs.aws.amazon.com/emr/latest/ReleaseGuide/spark-troubleshoot.html)). |
| Does the log go to another service? | No. A log-path run makes no network request. | Yes. The service reads the run's logs and Spark event data from your account ([architecture](https://docs.aws.amazon.com/emr/latest/ReleaseGuide/spark-troubleshoot.html)). |
| Does a model see the data? | The app makes no model calls. A model sees a run only if you connect an agent through MCP and choose to share its output. | The agents are powered by Amazon Bedrock. AWS documents PII masking before the model and a guardrail on each model call ([architecture](https://docs.aws.amazon.com/emr/latest/ReleaseGuide/spark-troubleshoot.html)). |
| Can data cross regions? | No network path exists to cross. | Prompts and results might be sent to other regions for inference. In some regions that means all global commercial AWS Regions ([cross-Region processing](https://docs.aws.amazon.com/emr/latest/ReleaseGuide/spark-troubleshooting-cross-region-processing.html)). |
| What does the provider keep? | Nothing. There is no service. | AWS states that it does not use customer content for service improvement or model training. It stores error stack traces, Spark logs and metrics, and analysis results as service metadata, with PII removed ([data handling](https://docs.aws.amazon.com/emr/latest/ReleaseGuide/spark-agents-service-improvements.html)). |

The two approaches suit different needs. A hosted agent reads runs on its
platform without a download and ties into that platform's access controls.
sparkforensics works on a log file you already have, so the log stays on
infrastructure you control.

## `--redact` is not a network control

`--redact` on the CLI and MCP tools pseudonymizes the application ID,
application name and host names in the output, so you can share a report.
It does not change which requests a mode makes.

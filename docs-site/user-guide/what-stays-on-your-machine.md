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
install the packed package, analyze a log path with TCP, TLS, HTTP and
`fetch` connections, UDP sends and DNS lookups recorded and rejected
(`tests/helpers/deny-network.js`), and fail if the process attempts one.

## No service in the middle

Some Spark analysis tools send your logs to a hosted service, where the
provider's systems read them. sparkforensics has no such service. The analysis
runs in the browser tab, the CLI or the local MCP server, so no third party
receives the log, and no provider keeps a copy.

A model sees a run only if you connect an agent through MCP and choose to share
its output. The app makes no model calls of its own.

## `--redact` is not a network control

`--redact` on the CLI and MCP tools pseudonymizes the application ID,
application name and host names in the output, so you can share a report.
It does not change which requests a mode makes.

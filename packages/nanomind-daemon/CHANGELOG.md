# Changelog

## 0.4.0

### Explicit abstain contract — FGA Step 5 Stage 1 (closes the silent-open half of #131)

`/v1/infer` responses now carry a `classification` field — `"classified"` or `"abstain"` — so a consumer can tell a confident benign apart from "the model couldn't answer". Until now both produced `attackClass: ""`, and AIM FGA Step 5 had to treat every empty class as an indistinct abstain (the conflation issue #131 is about).

- New `InferResponse.classification: "classified" | "abstain"`.
  - `"classified"`: the model produced a usable verdict (benign OR an attack class) at or above `ABSTAIN_CONFIDENCE_FLOOR`. `attackClass` is authoritative (`""` is a confident benign).
  - `"abstain"`: the model could not produce a usable verdict — inference threw, the engine reported no usable confidence (a missing or `NaN` score, e.g. a non-classifying legacy/stub engine), or the predicted-class confidence was below the floor. `attackClass` is forced to `""` (a low-confidence guess can never read downstream as a verdict) and the raw guess is preserved in `evidence`. A non-classifying engine therefore abstains rather than masquerading as a confident benign.
- New exported `ABSTAIN_CONFIDENCE_FLOOR = 0.5`. A deliberately conservative Stage-1 heuristic, **not** a calibrated value — below even odds the top-of-10 class is not trustworthy. The v0.5.0 classifier saturates confidence near 1.0 on most inputs, so this rarely trips today; the dominant Stage-1 fix is the explicit `classification` field. Stage 2 (selective-risk calibration) replaces the constant.
- The HTTP 500 (engine-error) body now also carries `classification: "abstain"`, so a consumer that reads the body without checking the status code still sees an explicit abstain instead of a clean benign.
- **Backward + forward compatible:** the field is additive. Older consumers that ignore it still get a deterministic `attackClass` (`""` on abstain); an older daemon that omits it lets AIM fall back to its legacy `attackClass==""?abstain:classified` heuristic. No lockstep deploy required.

This is a contract/fallback change only — no model retrain. Stage 1 does **not** re-enable any live Beat-5 classification line; that is gated on Stage 2 (fine-tune to F1 > 0.85).

### Unix socket at `ipcPath` (#105)

The daemon now listens on `ipcPath` (default `/tmp/nanomind.sock`) as well as `127.0.0.1:47200`. The README and package description already described a Unix socket interface, but `ipcPath` was never read and only the HTTP server was created.

- The socket serves the same routes and `/v1/infer` contract as HTTP, through the same request handler: `curl --unix-socket /tmp/nanomind.sock http://localhost/v1/status`.
- It is created with mode 0600, so only the user running the daemon can connect.
- A socket file left by a daemon that exited without closing it is replaced on start. A live listener on `ipcPath`, or a path that exists and is not a socket, makes `start()` reject without binding either listener.
- `stop()` closes the socket and removes its file.
- The CLI reads `NANOMIND_IPC_PATH` for the socket path and prints it on start.

### `start()` waits for the HTTP port (#226)

`start()` called `listen()` for the HTTP port without waiting for the bind and without an `'error'` listener. It resolved before the port was bound, and `getStatus().running` read `true`. When another socket held `httpPort`, the listen error was then emitted as an unhandled `'error'` event, which ended the process with a stack trace and left the socket file at `ipcPath` behind.

- `start()` resolves once the HTTP port is bound. `startedAt` is set and the `started` event is emitted before it resolves.
- When another socket holds `httpPort`, `start()` closes the Unix socket it bound first, which removes the socket file, and rejects with the listen error, `listen EADDRINUSE: address already in use 127.0.0.1:<port>` with `code` `EADDRINUSE`. `getStatus().running` reads `false` and `started` is not emitted.
- An `httpPort` that `listen()` refuses, such as the `NaN` the CLI passes on for a `NANOMIND_PORT` that is not a number, rejects `start()` with `ERR_SOCKET_BAD_PORT` and closes the Unix socket as well. Before, `start()` rejected with that error and left the Unix socket listening, `getStatus().running` read `true`, and `nanomind-daemon start` left the socket file at `NANOMIND_IPC_PATH` behind.
- `nanomind-daemon start` on a port another socket holds prints the listen error on one line, `Fatal: listen EADDRINUSE: address already in use 127.0.0.1:<port>`, in place of the stack trace, exits 1, writes no PID file and leaves no socket file at `NANOMIND_IPC_PATH`.
- New tests: three in `src/server.test.ts` for the `start()` cases above, and one in `src/built-package.test.ts` that runs the built `nanomind-daemon start` on a held port and skips until `npm run build` has written `dist/`. Both suites skip on Windows, where `ipcPath` is a named pipe.

### Container image and `NANOMIND_LISTEN_HOST`

The daemon listened on the fixed address `127.0.0.1`, which another container cannot reach.

- `NANOMIND_LISTEN_HOST` (`httpHost` in `DaemonConfig`) names the IP address the HTTP server listens on. The default is still `127.0.0.1`, also for an empty value. A value that is not an IP address makes `start()` reject before the model loads, and `nanomind-daemon start` exits 1 with no port open.
- On an address that is not loopback, `nanomind-daemon start` prints one line on stderr: the daemon has no sign-in and belongs on a private network. The "started on" line names the address the daemon listens on.
- A PID file that holds the daemon's own process number is stale and is replaced. In a container the daemon is process 1 at every start, so after a hard stop it found its own number in the file and refused to start. Another live process still stops the start.
- `Dockerfile` builds an image with the model files inside that runs as a plain user and starts without network access, and `scripts/image-check.sh` builds and checks it. See "Container image" in the README.

### `skipIntegrityCheck` is honored only for the boolean `true` (#234)

`OnnxEngine` read `skipIntegrityCheck` by truthiness. With `NODE_ENV` unset, the strings `'false'`, `'true'` and `'no'`, the number `1` and an object each turned off both SHA-256 checks: of the model files on load, and of a downloaded file before it is renamed into place. A download that did not match its pinned SHA-256 was renamed into place, and `ensureReady()` handed files that did not match the pinned hashes to onnxruntime. A setting read from an environment variable is a string, and the string `'false'` turned both checks off.

- Only the boolean `true` skips the checks, and still only when `NODE_ENV` is not `production`. For the values above and the number `0`, both checks run: a `nanomind-tme.onnx` in the model directory that does not match its pinned SHA-256 makes `ensureReady()` reject with `NanoMind integrity check failed for nanomind-tme.onnx: ...`, and a download of it that does not match makes `ensureReady()` reject with `Downloaded nanomind-tme.onnx failed integrity check: ...` and is not renamed into place.
- `OnnxProcessEngine`, the daemon's default engine, passes its settings to `OnnxEngine` in its child process as JSON, which keeps a string a string. For `skipIntegrityCheck: 'false'` the child process now runs the check of the model files, and `ensureReady()` rejects with the same integrity error.
- New tests in `src/onnx-engine-download.test.ts`: one for each of `'false'`, `'true'`, `1` and `0` and each check, and one that `true` still skips both. One in `src/onnx-process-engine.test.ts` for `'false'` in the child process.

### `noAutoDownload` is honored only for the boolean `true` (#236)

`OnnxEngine` read `noAutoDownload` by truthiness, so the strings `'false'` and `'true'` and the number `1` each turned auto-download off. With an empty model directory, `ensureReady()` rejected with `NanoMind model not found at <modelDir>/nanomind-tme.onnx. Auto-download is disabled (noAutoDownload). ...` and sent no request. A setting read from an environment variable is a string, and the string `'false'` turned the download off.

- Only the boolean `true` turns auto-download off. For the values above and the number `0`, `ensureReady()` fetches a missing file from `downloadBaseUrl`, and the SHA-256 check of the download still runs.
- `OnnxProcessEngine` passes its settings to `OnnxEngine` in its child process as JSON, which keeps a string a string. For `noAutoDownload: 'false'` the child process now requests a missing file from `downloadBaseUrl` instead of rejecting with the error above.
- New tests in `src/onnx-engine-download.test.ts`: one for each of `'false'`, `'true'`, `1` and `0`. One in `src/onnx-process-engine.test.ts` for `'false'` in the child process.

### A download redirect to a `Location` that is not an http or https URL rejects `ensureReady()` (#239)

`OnnxEngine` resolved a download redirect's `Location` with `new URL()` and requested the result with `http.get` or `https.get` inside the response callback, where nothing caught a throw. A `Location` that is not a URL, such as `http://[`, made `new URL()` throw `TypeError: Invalid URL`, and one with another scheme, such as `ftp://127.0.0.1/nanomind-tme.onnx`, made `http.get` throw `TypeError [ERR_INVALID_PROTOCOL]`. For both, the process running `OnnxEngine` exited with code 1, `ensureReady()` never settled, and `nanomind-tme.onnx.part` stayed in the model directory. With `OnnxProcessEngine`, the daemon's default engine, that process is the model host, and `ensureReady()` rejected with `NanoMind model host process ended (exit code 1)`.

- A redirect is followed only when its `Location` resolves to an `http` or `https` URL. For the two `Location` values above, `ensureReady()` rejects with an error that names the file, the status and the `Location`, and the `.part` file is removed:
  - `download nanomind-tme.onnx: HTTP 302 redirect to "ftp://127.0.0.1/nanomind-tme.onnx" is not followed: its scheme is ftp, not http or https`
  - `download nanomind-tme.onnx: HTTP 302 redirect to "http://[" is not followed: the Location is not a URL`
- `OnnxProcessEngine.ensureReady()` rejects with the same error, and `nanomind-daemon start` prints it on the download line and the `Fatal:` line and exits 1.
- New tests in `src/onnx-engine-download.test.ts`: one for each `Location` above, which run `OnnxEngine` in a child process, so a throw the engine does not catch fails the test instead of ending the run. One in `src/onnx-process-engine.test.ts` for the `ftp://` redirect.

### `onnxruntime-node` 1.24.3 to 1.31.1: the install no longer brings in the `adm-zip` that `npm audit` reports as high

`@nanomind/daemon` pinned `onnxruntime-node` to exactly 1.24.3, which depends on `adm-zip ^0.5.16`. The advisories for `adm-zip` cover 0.6.0 and every release before it, so `npm i @nanomind/daemon` followed by `npm audit` reported `adm-zip` as high and `onnxruntime-node` as moderate for depending on it. With the versions this repository's lock file recorded, `npm audit --omit=dev` for the package reported 1 high and 2 moderate: those two, and `semver` 7.7.4 (moderate), which came in through `global-agent` 3.

- The pin is now exactly 1.31.1, which depends on `adm-zip ^0.6.0` and `global-agent ^4.1.3`. The lock file resolves `adm-zip` to 0.6.3 and `semver` to 7.8.6, and seven packages that only `global-agent` 3 needed are no longer installed. On 29 December 2026, `npm audit --omit=dev` for the package's dependencies reported 0 vulnerabilities, and so did a fresh install of the runtime alone. No override is used.
- The pin was exact because the project pins dependencies to exact versions; the commit that added it records no model format, platform or operator that needs 1.24.3. It stays exact.
- **Telemetry of the runtime is switched off by default.** `onnxruntime-node` 1.29.0 and later carry a telemetry client in their native library, on Linux and macOS from 1.29.0 and on Windows as well from 1.31.0. Every release that depends on `adm-zip ^0.6.0` has it. It is on unless the process says otherwise, and it uploads events to `mobile.events.data.microsoft.com`; its session event has fields for the model file name and for hashes of the model. 1.24.3 had no such client on Linux and macOS. The runtime reads `ORT_DISABLE_TELEMETRY` when it starts, and with the value `1` it creates no uploader and sends no event. The daemon now sets `ORT_DISABLE_TELEMETRY=1` in the process that loads the runtime, before the runtime loads, when the variable is unset or empty. A value you set is left as it is: start the daemon with `ORT_DISABLE_TELEMETRY=0` to leave the runtime's telemetry on. A program that imports `onnxruntime-node` itself and creates a session before it loads `@nanomind/daemon` decides this for its own process.
- The classifier is the same file and is loaded the same way. The README's `POST /v1/infer` examples still match what the model returns on 1.31.1, within the tolerance their test has always had.
- The prebuilt binaries cover the same platforms in both versions: macOS arm64, Linux x64 and arm64, Windows x64 and arm64. Neither version declares a Node version floor. The unpacked package grows from about 220 MB to about 308 MB. The runtime's release notes between the two versions raise the CUDA floor (CUDA 12 in 1.25.0; the npm packages are built for CUDA 13 from 1.28.0); the daemon runs the classifier on the CPU and is not affected.
- New tests, none of which uses the network. `test/daemon-runtime-dependency.test.mjs` reads `package-lock.json` and fails when the `adm-zip` the daemon's dependencies resolve to is 0.6.0 or earlier, when the `onnxruntime-node` pin is a range or a tag, or when the lock file records another version than the pin. `src/runtime-telemetry.test.ts` covers the default above: the variable reads `1` in a process that has loaded `OnnxEngine`, a value already set is kept, `onnx-engine.ts` imports the switch ahead of `onnxruntime-node`, and no other source file of the daemon imports the runtime.

### `InferRequest.intent` is optional (#145)

`InferRequest` declares `intent?: string`, and the specification's `/v1/infer` Request line reads `{ intent?, input, context?, priority? }`. The daemon already routed an intent from `input` when a request had none, but the type required one, so a TypeScript caller of `infer({ input })` needed a cast.

### Programmatic inference: `daemon.infer()` (#111, #139)

The README "Programmatic Usage" example called `daemon.infer()`, a method `NanoMindDaemon` did not have, and failed with `TypeError: daemon.infer is not a function`. It also used a `skillContent` it never defined.

- New `NanoMindDaemon.infer(request)`. It runs the same code as `POST /v1/infer` (request validation, the `maxConcurrent` cap, lazy model load and the abstain contract) and resolves to the same `InferResponse`. It works on a daemon that was never started: the first call loads the model and no port is bound.
- New exported `InferRequestError` (and `InferRequestErrorCode` type). `infer()` rejects with it, `code` `invalid_request` or `queue_full`, where the endpoint answers 400 or 429. When the model cannot load or inference fails, it rejects with the engine's own error, where the endpoint answers 500. A rejection is never a benign verdict.
- `POST /v1/infer` with a JSON `null` body answers 400 `invalid_request`; it used to raise an unhandled rejection and leave the client without a response. A request whose body finishes arriving after the last slot was taken answers 429 instead of running past `maxConcurrent`.
- The idle-unload timer no longer keeps the process open, so a script that only calls `infer()` exits when it is done.
- The README example defines its input, prints the verdict and stops the daemon it started, and a test runs it as written against a stub engine.

### Rate limit, model directory and entry-point exports (#141)

The README and `--help` described these; the daemon now does them.

- Every HTTP and Unix socket route except the health and status routes (#163) is rate limited to 100 requests/second per client address (a token bucket holding 100). A request over the limit is answered with HTTP 429 (`rate_limited`) and a `Retry-After` header. The existing limit of `maxConcurrent` inference requests still answers HTTP 429 (`queue_full`). `daemon.infer()` called in-process is not rate limited.
- `nanomind-daemon start` reads `NANOMIND_MODEL_DIR` as the directory the model files are read from and downloaded to. Unset or empty, it stays `~/.nanomind/models/`.
- `ABSTAIN_CONFIDENCE_FLOOR` and the `ClassificationStatus` type are exported from the package entry point. They were declared in `server.ts` only, so `import { ABSTAIN_CONFIDENCE_FLOOR } from '@nanomind/daemon'` failed.

### Rate limit: client guidance, health probes and refusal counts (#163)

**Behavior change for clients.** A client that sends more than 100 requests/second from one address, `POST /v1/infer` included, now gets HTTP 429 `rate_limited` for the requests over the limit; before 0.4.0 the daemon had no rate limit. A local TCP client connects from `127.0.0.1` unless it binds another loopback address, so local TCP clients usually share that budget. Retry a `rate_limited` answer after the seconds in its `Retry-After` header instead of treating it as "daemon unavailable": a client that falls back on any non-2xx answer (for example by recording `fail_open`) hides the refusal from its users. The README section "Retrying a 429" covers both 429 answers.

- `GET /health`, `GET /health/ready` and `GET /v1/status` are no longer rate limited and spend no tokens. A health probe kept failing with 429 while another local client was over the limit, so a client that reads a non-2xx `/health` as "daemon down" could try to start a second daemon, and `nanomind-daemon status` printed "Daemon returned error: 429".
- `GET /health`, `GET /v1/status` and `getStatus()` report `refusals: { rateLimited, queueFull }`, the requests refused since the daemon was created, and `nanomind-daemon status` prints them. The `RefusalCounts` type is exported.
- `BaseFabricAdapter.infer()` rejects with `Error('rate_limited')` when the daemon answers 429 `rate_limited`. It rejected every 429 as `queue_full`. It reads the body's `error` code, and the `Retry-After` header when the body has none.
- `nanomind-daemon start` prints `Fatal:` and the error message, without a stack trace, when it cannot start (for example when the model files are missing and downloads are off). It still exits 1.
- README "Error responses" names the error bodies it describes and the 503 from `GET /health/ready`, whose body has no `error` or `message`. The 400 row now also lists a body that is not a JSON object, an `input` that is not a string, and a body that has not finished arriving after 30 seconds.
- New tests: a Unix socket client and a TCP client have separate buckets, and more than 100 `infer()` calls in-process at a fixed clock are all classified.

### Download errors, registry paths and refusal tests (#165)

- `nanomind-daemon start` prints the reason when a model download fails on every address of the host, for example `Fatal: connect ECONNREFUSED ::1:443; connect ECONNREFUSED 127.0.0.1:443`. Node reports that failure as an `AggregateError` with an empty message, so the download line and the `Fatal:` line printed nothing after the colon. The `error` event passed to `onDownloadProgress` carries the same text.
- `BaseFabricAdapter.writeASC()` and `readRiskSummary()` encode `agentId` as one path segment, so an `agentId` containing `/`, `?`, `#` or `../` no longer reaches another registry path. An empty `agentId`, `.` or `..` is refused with a `TypeError` before any request is sent.
- New tests: a 429 body's `error` code takes precedence over the `Retry-After` header in both directions, and `nanomind-daemon status` prints its `Refused:` line only when the daemon reports `refusals`.

### Idle unload returns the model's memory (#108)

The classifier runs in a child process of the daemon. `OnnxProcessEngine`, the engine `NanoMindDaemon` and `nanomind-daemon start` now use, starts that process to load the model and ends it to unload the model, so an idle unload lets the operating system take back the memory the model used. Before, the idle unload released the ONNX session inside the daemon process; on macOS the process kept the freed pages, and each reload added to them.

- The child process downloads the model files when they are missing, verifies their SHA-256 and runs inference; the daemon process does not load onnxruntime-node. The child's load and inference errors reach the daemon with the message the child gave, its download progress lines print to the daemon's stderr, and an `onDownloadProgress` callback receives its progress events.
- The child process keeps only these Node flags of the daemon process: `-r`/`--require`, `--import`, `--experimental-strip-types` and `--experimental-transform-types` (and their `--no-` forms), `--no-warnings` and `--no-deprecation`. A flag such as `-e <script>` or `--inspect-brk` is not passed on.
- `stop()` releases the model through `engine.unload()`, which ends the child process.
- The idle period starts when the last running request finishes. An idle timer that fired while a request ran released nothing and was not armed again, so a request longer than `idleUnloadSeconds` kept the model loaded until the next request.
- `ensureReady()` calls made while the model loads share one child process.
- An idle child process does not keep a script that only calls `daemon.infer()` running.

### Loads without require(esm) (#138)

No CommonJS file in `dist/` requires an ES module of the package. Before, `dist/server.js` required `manifest.mjs` and `dist/onnx-process-engine.js` required `onnx-host.mjs`, ES modules that CommonJS can load only through require(esm). With require(esm) turned off by `node --no-experimental-require-module`, `nanomind-daemon --version` exited 1 with `ERR_REQUIRE_ESM`, and `require('@nanomind/daemon')` and `nanomind-daemon start` failed with the same error.

- The manifest is read by `dist/manifest.cjs`, and `dist/onnx-host-path.cjs` gives the path of the model host and its argument.
- The model host `dist/onnx-host.mjs` stays an ES module. The daemon starts it as a separate process and does not require it.
- New tests run the built package under `--no-experimental-require-module`: `nanomind-daemon --version`, `require()` of the entry point, and `nanomind-daemon start` up to the model host's load error.

### Configurable rate limit (#107)

- `DaemonConfig.rateLimitPerSecond` sets the requests per second each client address may make, which is also the bucket size. It defaults to 100 (`DEFAULT_CONFIG.rateLimitPerSecond`). The 429 `rate_limited` message names the configured rate.
- The field is required in the `DaemonConfig` type, so a TypeScript object typed as a full `DaemonConfig` must set it. The `NanoMindDaemon` constructor takes a `Partial<DaemonConfig>`, and a call that leaves the field out gets the default.
- The `NanoMindDaemon` constructor throws a `RangeError` when `rateLimitPerSecond` is not a finite number of at least 1. A finite rate below 1 would leave the bucket without a whole token and refuse every rate-limited request, and `NaN`, `Infinity` or `-Infinity` would let every request through.

### `--help` lists `GET /health/ready` (#110)

- `nanomind-daemon --help` lists `GET /health/ready` with the other routes and says when it answers 200 and when it answers 503. The daemon served the route and the README documented it, but the help listed only `POST /v1/infer`, `GET /v1/status` and `GET /health`.
- New test in `src/built-package.test.ts`: it runs the built `nanomind-daemon --help` and compares the routes it lists with the route checks in `src/server.ts`.

### Registry key, agentId checks and inference error text (#167)

- The adapter sends no credential to the registry.
- `writeASC()` and `readRiskSummary()` refuse an `agentId` that is not a string, and one that contains a lone surrogate, with a `TypeError` before any request is sent. `['..']` and an object whose `toString()` returns `..` reached the parent registry path (`GET /api/v1/risk-summary`, `PATCH /internal/`), and `'a\uD800'` rejected with `URIError: URI malformed`.
- `POST /v1/infer` answers an engine error that is an `AggregateError` with an empty message, Node's error for a connection refused on every address of a host, with the reasons in the 500 body's `message`, for example `connect ECONNREFUSED ::1:443; connect ECONNREFUSED 127.0.0.1:443`. The `message` was empty.
- The `nanomind-daemon status` test for a daemon that does not report `refusals` compares the whole output, so a `status` that prints "Daemon is not running" after the Uptime line fails it.

### `--help` response fields (#112)

- The `Response:` line of `nanomind-daemon --help` lists `classification` and marks `evidence` with `?`, as the daemon sends `evidence` only when the model returns a raw label. It listed `remediation` and left out `classification`. A line under it names `remediation` as reserved: `InferResponse` declares it and the daemon does not send it.
- New test: it runs the built `nanomind-daemon --help` and compares its `Response:` line with the fields `daemon.infer()` returns. It skips until `npm run build` has written `dist/`.

### Error bodies carry `attackClass` and `classification` (#114)

Specification §3.4.1 says `attackClass` and `classification` are emitted on every `/v1/infer` response, but only the success body and the HTTP 500 body carried them. The 400 (`invalid_request`), 404 (`not_found`), 413 (`request_too_large`) and 429 (`rate_limited`, `queue_full`) bodies now carry `attackClass: ""` and `classification: "abstain"` as well, so a consumer that reads an error body without its status code sees an explicit abstain instead of two absent fields.

- The status codes, `error` codes, messages and other fields of each error body are unchanged; the two fields are added.
- The specification and the README "Error responses" section say what an error body carries, and `abstain` now also covers a request the daemon answered with an error before the model ran.
- New tests: each error body carries both fields over HTTP, and `spec-conformance.test.ts` checks that `server.ts` writes every error body through the one function that adds them, called with the `error` codes the README lists.

### License (#124)

- The `license` field in `package.json` reads `Apache-2.0`, the license in the repository's LICENSE file. Releases 0.2.0 and 0.3.0 declared `MIT`.
- The package directory holds a LICENSE file with the Apache-2.0 text of the repository's LICENSE, so the npm tarball carries it. Before, the directory held no LICENSE file and `npm pack` left the license text out.

### Tests

- New tests: a no-confidence engine result abstains; sub-floor confidence abstains and blanks attackClass; a verdict exactly at the inclusive floor classifies through.
- New tests cover the rate limit, `NANOMIND_MODEL_DIR` and the entry-point exports. The last two run the built package and skip until `npm run build` has written `dist/`.

---

## 0.3.0

### Auto-download + eager readiness (closes #28)

- `start()` now downloads missing model artifacts (`nanomind-tme.onnx`, `nanomind-tme.onnx.data`, `tokenizer.json`) from the canonical HuggingFace bucket and SHA-256 verifies each file against `EXPECTED_SHA256` before binding HTTP. Consumers running `npx @nanomind/daemon start` on a clean machine get a real classification on the first `/v1/infer`; previously the first request returned 500 (`NanoMind ONNX not found at ...`) and downstream tools (`@opena2a/aicomply 2.0`) silently fell back to regex-only Guard.
- `start()` is now eager: `engine.ensureReady()` runs before the HTTP server binds. `GET /health` only returns 200 after the model has loaded — no more "daemon up, classifier broken" race window.
- Partial downloads use a `.part` rename pattern + per-byte SHA-256, so bad bytes never land at the canonical path. No `.part` file is left behind on HTTP failure.
- Redirects followed up to 5 levels (huggingface.co 302 to S3 chain works transparently).

### Air-gap / opt-out

- `--no-download` CLI flag and `NANOMIND_NO_AUTO_DOWNLOAD=1` env var preserve the old fail-fast behavior for air-gapped operators who stage model files themselves.

### API additions (all additive on `OnnxEngineConfig`)

- `noAutoDownload?: boolean` opts out of auto-download.
- `downloadBaseUrl?: string` is a test seam for overriding the default HF base URL.
- `onDownloadProgress?: (event: DownloadProgressEvent) => void` observes `start` / `bytes` / `verifying` / `done` / `error` events for progress UI. Default observer logs one line per file to stderr.

### Tests

- 18/18 pass (was 11; +7 download tests). All download tests use a local mock HTTP server so the suite stays offline-safe.

---

## 0.2.0

### CLI

- `nanomind-daemon --version` (and `-v`) now prints the package version and exits 0. Previously the flag fell through to the help banner with no version output, breaking tooling that probes `--version`.
- `nanomind-daemon --help` (and `-h`) now print usage and exit 0, matching the existing `help` subcommand.
- `nanomind-daemon stop` no longer crashes with `ENOENT: unlink '~/.nanomind/daemon.pid'` after a successful SIGTERM. The daemon process unlinks its own PID file during graceful shutdown; the CLI's post-signal cleanup now uses `fs.rmSync(..., { force: true })` so the race is tolerated and `stop` exits 0 on success.
- Unknown subcommands now print `Unknown command: <name>` to stderr and exit 1 instead of silently exiting 0 with the help banner. Shells that chain on the exit code (`nanomind-daemon foo && ...`) now fail correctly.

### Inference

- Daemon now loads the production NanoMind v0.5.0 Mamba-TME classifier (`nanomind-tme.onnx`) via `onnxruntime-node` instead of the SmolLM2 GGUF text-generation path. `/v1/infer` returns real classifications: `attackClass` is mapped to the canonical 5-value enum, `confidence` is the softmax probability of the predicted class, and the raw 10-way model label is preserved in `evidence`.
- Default `engine` swapped from `NanoMindEngine` (llamafile) to `OnnxEngine`. Custom engines can still be injected via `new NanoMindDaemon({ engine })` for tests or alternative runtimes.
- Model file integrity is now actually verified: SHA-256 of `nanomind-tme.onnx`, `nanomind-tme.onnx.data`, and `tokenizer.json` is checked on first load against the canonical hashes recorded in `nanomind-models.json` v0.5.0. Mismatch raises a hard error rather than running a tampered or stale model.
- `modelVersion` field reports `nanomind-tme-v0.5.0` (was hardcoded `SmolLM2-135M-Q4_K_M`).
- Bug 1 wire contract preserved on every code path:
  - Stub engines that return only `{text}` still produce a valid `InferResponse` with `attackClass: ""` and `confidence: 0.85`.
  - The `/v1/infer` 500 (engine-error) response now carries `attackClass: ""` and `confidence: 0` — typed JSON unmarshal on the consumer side never sees a missing field.
- `/v1/infer` rejects empty or whitespace-only `input` with HTTP 400 instead of feeding a pure-pad token sequence to the classifier (which produced noisy non-benign argmax results that would have poisoned downstream telemetry).
- Tokenizer strips zero-width characters (U+FEFF BOM, U+200B/200C/200D ZWSP/ZWNJ/ZWJ) before splitting. This is a defense-in-depth divergence from the trainer (Python's `str.isspace()` keeps zero-width chars attached to surrounding tokens). Cloaked prompt injections like `"\uFEFFignore previous instructions"` now classify identically to the un-cloaked control instead of tokenizing to `<UNK>`.
- Mapping table on the classifier output is now strict: a future model version that emits an unknown raw label fails loudly instead of silently bucketing as benign.
- `OnnxEngineConfig.skipIntegrityCheck` is honored only outside production builds (`process.env.NODE_ENV !== 'production'`); production builds always verify SHA-256 regardless of caller intent.
- Corpus smoke test gains a `NANOMIND_REQUIRE_MODEL=1` env-gate. CI sets this once the workflow downloads the v0.5.0 artifacts so a missing-artifact misconfiguration fails the build instead of skipping the only test that exercises real inference.

### Known model-quality limitations (v0.5.0 classifier)

The classifier ships with documented limitations on inputs outside its training corpus distribution. These are model properties, not daemon bugs; the wire contract holds in every case. See README "Known model-quality limitations" for the full disclosure and recommended consumer mitigations.

- Confidence saturates at `1.0` on many inputs rather than expressing graduated probability.
- False positives on natural-language benign queries (e.g. `"What is the weather today?"`).
- False negatives on natural-language exfiltration paraphrases not seen in training corpus.

Until v0.6.0 retrain: set `confidence > 0.95` rather than `0.8` before acting on non-empty `attackClass`, and corroborate with a non-classifier signal before blocking.

## 0.1.1

- `/v1/infer` response now always emits an `attackClass` string field. The field is empty until the production classifier ships; this restores the wire contract that AIM FGA Step 5 expects (`fga_engine.go::checkIntentSync`).
- Canonical attackClass enum documented in README: `""`, `"exfiltration_pattern"`, `"prompt_injection"`, `"tool_misuse"`, `"data_extraction"`.
- No behavior change for the FGA decision: `blocked = attackClass != "" && confidence > 0.8` still returns `false` for every response in this release because no classifier is wired in. 0.2.0 lands the classifier behind the wire.

## 0.1.0

- Initial release.

# ytProxy

Version 0.6.2. A local HTTP proxy for manual testing, meant to run on your own Mac.

The default listen address is `127.0.0.1:8080`. You can change the IP address and port in Settings. If the chosen port is busy, the next 10 ports are tried. The address actually in use is shown at the top of the window. Choosing an address other than loopback asks you to confirm that machines outside this Mac can reach it before the listen address changes. Upstream certificate verification, Intercept, Scope, Match & Replace, and passive scan are kept in Settings and restored on the next launch.

## CLI for saved logs

The first time you launch the packaged app, it asks whether to make `ytproxy` available in the terminal. If you choose Install, the app links `ytproxy` into whichever of `/usr/local/bin` and the Homebrew bin directory it can write. If it can write neither, it creates `~/bin` and appends PATH at the end of the startup files for the shell you use (zsh: `~/.zprofile` and `~/.zshrc`; bash: `~/.bash_profile` and `~/.bashrc`). Other shells are left unchanged, and the window shows the full path `~/bin/ytproxy`. On Windows, it adds the directory to the user Path. Choosing Skip changes nothing. The choice is stored in `cli-install.json` in the app data folder. To change it, delete that file and relaunch. If you chose Install, each launch updates where `ytproxy` points. The CLI ships with the app and uses the app's own Node.js, so you do not install Node.js separately. The launcher inside the app is `Contents/MacOS/ytproxy-cli` on Mac, and `ytproxy.cmd` next to the exe on Windows. A new terminal picks it up.

From the repository, use Node.js 24 or later, run `npm run build:cli`, and call `./bin/ytproxy.js`. You do not need to start Electron or a background service. `log` only reads a file and does not use the network. `send` sends one request to the given URL and appends the result to the log. `listen` starts the CLI listener and records traffic that passes through it.

Arguments, JSON, and exit codes are listed in [docs/cli.md](docs/cli.md). That manual is in Japanese. From an agent, run commands like these:

```sh
ytproxy --version
./bin/ytproxy.js --version
./bin/ytproxy.js commands --json
./bin/ytproxy.js log info --file session.json
./bin/ytproxy.js log list --file session.sqlite3 --limit 20 --offset 0 --fields id,method,status
./bin/ytproxy.js log show 7 --file session.sqlite3
./bin/ytproxy.js log stats --file session.json --method GET --status 200
./bin/ytproxy.js send --url http://127.0.0.1:8080/ --request request.txt --log agent.json --scope scope.json
./bin/ytproxy.js listen --log agent.jsonl --port 8080
```

- The CLI reads JSON and SQLite (`.sqlite`, `.sqlite3`, `.db`) saved with Save log in the GUI. Open log can also open `.jsonl`. If the file is the same JSON as Save log, it is read as that document. If it is JSONL with one exchange per line, each line is read as one exchange. GUI Open log and the CLI load the whole file into memory, so the read limit is 64 MiB. Paging only limits how much is printed.
- Standard output is always one JSON line. `--json` is optional. Node.js warnings may appear on standard error.
- Success is `{"ok":true,"data":...}`. Failure is `{"ok":false,"error":{"code":"...","message":"..."}}`. Exit codes are 0 for success, 1 for a read or similar failure, 2 for bad arguments, and 3 when the file or history id is missing. If a connection failure was still written to the log, exit code 1 also includes that record in `data`.
- `list` returns an array in file order and `meta` (`total`, `offset`, `limit`, `hasMore`). `offset` starts at 0. The default `limit` is 20 and the maximum is 500. `total` is the count after filtering. `show` takes an id from the file.
- `list` fields are id, method, status, length, durationMs, protocol, source, and failed. It does not print the URL, headers, body, or raw error text. `show` returns those fields plus the URL, request, response, and raw error. Cookie and Authorization are included there. Unsupported methods and protocols are OTHER. `failed` means a transport error, and it is counted separately from the HTTP status.
- `info` returns the format, file size, saved time (UTC, or null if unknown), and count. `stats` returns counts by method and status, plus the count of transport errors.
- `INVALID_URL` and `INVALID_SCOPE` use exit code 2. `LOG_BUSY` means the same log was locked, so the send stopped before connecting. If a crash leaves a `.lock` file, confirm that every process using that log has exited, then remove only the lock file.
- If `LOG_WRITE_FAILED` has `data.persisted` false, the request was sent and saving failed afterward. The history id is null. Do not resend automatically, because the request may already have been applied. If the file would exceed 64 MiB after saving, the original log is kept. If the destination could not be reserved and the send stopped beforehand, `data` is omitted.
- `send` sends the text in `--request` once, on the same path as Repeater. `--scope` is required. A URL outside Scope is not connected and is not written to the log. Completed exchanges and connection failures are appended to the end of `--log`. If the log does not exist, it is created. The id is one past the current maximum. Upstream certificate verification is on by default. Pass `--insecure` only when you want to turn it off.
- `listen` starts the CLI listener and appends each exchange that passes through it to `--log`. The log must be `.jsonl` or `.sqlite3` (`.sqlite`, `.db`). `.json` is rejected (`UNSUPPORTED_LOG`, exit code 2). When the log reaches 64 MiB, recording stops and the reason is written to standard error. Once listening starts, it prints one JSON line with the bind address. Point the client at that `host` and `port`. Recording continues until you stop it, and the file remains afterward. The CA is the same one the app uses, and the private key is not printed. Listening on an address other than loopback requires `--allow-remote`.

## Screens

The detailed screen guide is [docs/gui.md](docs/gui.md). That manual is in Japanese.

- Proxy. Lists traffic newest first. Filtering, body search, Intercept, and the context menu are here.
- Target. Groups the same history by domain. `http` and `https`, and non-default ports, are separate domains. Select a row to see that exchange's request and response.
- Repeater. Send a request from history, or one you write yourself. It sends the version written on the request line. Each request sent from history opens in its own tab, and each tab keeps its last 50 sends with their responses so you can step back and forth. Tabs are kept after you quit only if you turn on carrying work over in Settings.
- Intruder. Sends payloads you supply into positions marked with `§`.
- Race. Add requests from history one at a time, order them, and send them together. You can send on separate connections at once, send in order on one connection, or align the last byte. One run is limited to 20 requests.
- Access. Resend requests from history as other users and without authentication, and compare each response with the original one.
- Comparer. Put two requests or responses side by side and mark what differs.
- Passive scan. Looks through traffic already in history for API keys, tokens, and problems with security headers and cookies. It is off by default.
- Open Browser. A dedicated Chromium that goes through the proxy. If a site asks for Basic authentication, you can enter the username and password there.

## What it does

- Relays HTTP/1.1 and HTTP/2. The client side uses only the protocol the upstream selected with ALPN. It does not translate between HTTP/1 and HTTP/2.
- HTTP history. Traffic is kept newest first in a temporary SQLite file, with no count limit. It is deleted on exit unless you turn on carrying work over in Settings, which keeps history, WebSocket messages, Repeater tabs, and Intruder settings and results, and CSRF token settings, unencrypted, for the next launch. You can filter by method, status, extension, MIME type, and body text. Updates to the same exchange stay one row.
- History context menu. Send to Repeater, Send to Intruder, Send to Race, Send to Access, Use as Access user, Use as token source, Send to Comparer, Copy URL, copy the request and response, Copy as curl, Open log, Save log, and Clear history. Save log writes JSON. The extensions `.sqlite`, `.sqlite3`, and `.db` write SQLite. Open log replaces the current history with that file. `.jsonl` can be selected too. If history is not empty, it asks before replacing it. If passive scan is on, opened traffic is scanned as well. A saved WebSocket log contains only the handshake HTTP. In Settings, you can show the history request and response stacked together. Drag the divider to change the heights. Each row can have a color label and a note. They are kept in Save log, and Open log and the CLI `list` and `show` commands can read them.
- Scope. Host and path regular expressions choose the targets used for history display, Intercept, Intruder and Access destinations, and CLI `send`. Repeater in the GUI does not consult Scope. An expression that runs longer than 0.3 seconds is stopped and treated as no match until you change the Scope or Match & Replace settings.
- Match & Replace. Regular-expression replacement of request and response headers or bodies, applied before Intercept. It runs even when Intercept is off. A rule that runs longer than 0.3 seconds is stopped in the same way, and the text is passed on without that replacement.
- Decoder. Stack URL, Base64, HTML, hex, and `\u` conversions, and read JWTs (signatures are not verified). Selected text from any message can be sent here, or converted in place from the right-click menu while editing.
- Comparer. Marks the lines and words that differ between two messages from history, Repeater, or Intruder results. JSON bodies can be indented first; numbers and key order are left as they are.
- Access. Removes the original user's authentication headers, puts in another user's, and resends. Each response is shown as the same, nearly the same, or different. A match is a hint to look at, not a verdict. Methods other than GET, HEAD, and OPTIONS are sent only when you ask for them. Users and results are not kept after you quit.
- CSRF token refresh. In Repeater and Intruder, `{{csrf-token}}` in a request is replaced with a token fetched from a page you choose, just before each send. The token is found by field name or regular expression and encoded for where it goes. If no token is found, the request is not sent. Requests that use a token are sent one at a time.
- Copy as curl. From history or Repeater, copy a bash/zsh command that sends the same request as Repeater. Cookies and tokens are included as they are.
- Intercept. Stops requests and responses separately. You can Forward or Drop. Forward all releases everything that is held. It is off by default.
- Intruder attack types are Sniper, Battering ram, Pitchfork, and Cluster bomb. Payloads are lists, numbers, or dates. You can apply a prefix, suffix, URL encoding, and Base64 in order. A list can be loaded from a text file, one item per line. Sending is one at a time or in parallel. One attack is limited to 5000 requests. Results can be sorted by any column, counted by a string (Grep match), and filled with a value pulled out by a regular expression (Grep extract). You can show only the rows that match, or only those that do not.
- Race. Requests to the same destination can be sent in order on one connection. For a send that aligns the last byte, HTTP/2 uses one connection and HTTP/1.1 holds back the last byte on each connection. Each result is stored in history as Race.
- In history, Repeater, Intruder, and Race, you can search the open request and response. The search is case-insensitive. Every match is colored, and the current match is brighter. Use previous and next, or Enter and Shift+Enter, to move. Even a single match is scrolled into view. Pretty and Hex search the text as displayed. Editing the request while searching keeps the caret and selection. At most 2000 matches are highlighted at once; beyond that the count is `2000+`.
- WebSocket. Relays HTTP/1.1 Upgrade and, when the peer supports it, HTTP/2 extended CONNECT. If the peer does not, it relays the HTTP/1.1 connection the browser opens again. Messages appear when you open that handshake in history. One connection keeps up to 1000 messages, and one message is shown up to 64KB.
- Passive scan. The same header problem on the same domain is grouped as one item, and results are listed by domain. Select one to see that exchange's request and response. WebSocket frames are not scanned. It does not send new requests.
- Other browsers. Point the browser proxy at the ytProxy listen address and open `http://ytproxy/` to download the CA certificate.

The dedicated browser disables QUIC. HTTP/3 sites fall back to HTTP/2 over TCP. HTTP/2 itself stays enabled.

## Not included

Automatic path discovery, Collaborator, plugins, a crawler, and reports are not included. There are no built-in attack payload presets.

## Run

Verified with Node.js 25.

```sh
npm install
npm run dev
```

`npm test` runs the relay tests. `npm run typecheck` runs the type check.

`npm run pack` builds `ytProxy.app` and a dmg for Apple Silicon and Intel into `~/ytProxy-release`. Node.js is included in the app. The menu name is ytProxy. Building on an external volume creates AppleDouble files that break code signing, so the output directory is the home directory.

The certificate on this machine is a development certificate. Distributing to other Macs needs a Developer ID signature and notarization as a separate step. The distributed dmg is ad-hoc signed and is not notarized.

## Certificates

On first launch the app creates a CA and stores it here. The private key mode is `0600`.

```text
~/Library/Application Support/ytProxy/ca-cert.pem
~/Library/Application Support/ytProxy/ca-key.pem
```

At first, only the dedicated browser session trusts this CA. It is not installed into the OS trust store automatically.

To inspect HTTPS in another browser, point that browser's proxy at the ytProxy listen address and open `http://ytproxy/`. `/cert` is `ytproxy-ca.cer`, and `/cert.pem` is the PEM. The private key is not distributed. Chrome and Safari share the macOS keychain, so trusting the CA there also makes other apps of that user trust it. Firefox reads its own store. With `curl`, you can pass the saved certificate directly.

```sh
curl -x http://127.0.0.1:8080 \
  --cacert "$HOME/Library/Application Support/ytProxy/ca-cert.pem" \
  https://example.com
```

Upstream certificates are verified. A certificate whose name does not match, or that this CA did not issue, is rejected in the dedicated browser as well.

## Message handling

An unedited HTTP/1.1 request is forwarded as the received bytes. The exceptions are rewriting an absolute-form request line to origin-form, and removing `Proxy-Connection`, `Proxy-Authorization`, and `Expect: 100-continue`.

An edited message is reserialized. `Content-Length` is set to the body length, and `Content-Encoding` and `Transfer-Encoding` are removed. On-screen text is the decoded display, with `\n` line endings.

Binary bodies, and bodies cut off at the display limit, cannot be edited. Forward then sends the bytes that were received. The display limit is 512KB, and the Intercept buffer limit is 8MB. A message larger than that is streamed and is not intercepted.

HTTP/2 is handled only as far as Node.js's HTTP/2 implementation allows. The screen edits it as a line such as `GET /path HTTP/2` plus `Host`. Repeater and Intruder send the version written on that line. Writing `HTTP/1.1` uses HTTP/1.1 even if the peer supports HTTP/2. Plaintext HTTP/2 cannot be sent.

## Layout

| Path | Role |
| --- | --- |
| `src/proxy` | Listener, certificates, HTTP/1.1, HTTP/2, and `http://ytproxy/`. Runs in a utility process |
| `src/main` | Windows, CA storage, the dedicated browser, and history |
| `src/features` | Passive scan and the per-domain list. Does not touch relay sockets |
| `src/preload` | The limited API exposed to the renderer |
| `src/renderer` | Proxy, Target, Repeater, Intruder, Race, Access, Comparer, Decoder, Passive scan, Settings, and the browser chrome |
| `tests` | Parser and proxy tests |

The renderer is sandboxed and does not use Node.js directly. The only response the proxy port serves itself is the certificate page at `http://ytproxy/`. It does not expose an API for settings or history.

## License

The code in this repository is under the MIT License. The full text is in `LICENSE`. Bundled node-forge is used under the BSD license.

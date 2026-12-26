# ytproxy CLI

バージョン 0.6.2 のコマンド操作マニュアルです。標準出力は常に JSON 1 行です。エージェントはこのコマンドだけを使い、保存ログの本文は `log show` と `send` の結果から読みます。画面の操作は [gui.md](gui.md) です。

## 呼び出し

配布アプリを一度起動すると、ターミナルから `ytproxy` が使えます。Node.js の追加インストールは不要です。アプリ内の起動口は Mac が `Contents/MacOS/ytproxy-cli`、Windows が exe の隣の `ytproxy.cmd` です。

リポジトリから使うときは、Node.js 24 以上でビルドしてから実行します。

```sh
npm run build:cli
./bin/ytproxy.js --version
```

このあとの例は `ytproxy` と書きます。リポジトリでは `./bin/ytproxy.js` に読み替えます。

`log` はファイルを読むだけで、ネットワークへは出ません。`send` は待受プロキシを起動せず、指定した URL へ直接 1 件送ります。`listen` は CLI 自身が待受し、通った通信を `--log` へ残します。GUI の一時履歴は使いません。記録先は `--log` で指定した Save log と同じ形式のファイルです。

## 共通の応答

成功:

```json
{"ok":true,"data":{}}
```

失敗:

```json
{"ok":false,"error":{"code":"INVALID_ARGUMENT","message":"ytproxy --help で引数を確認してください"}}
```

接続失敗や送信後の保存失敗では、`error` に加えて `data` が付くことがあります。標準エラーには Node.js の警告が出ることがあります。判定には標準出力の JSON と終了コードを使います。

| 終了コード | 意味 |
| --- | --- |
| 0 | 成功 |
| 1 | 読み取り、送信、保存の失敗 |
| 2 | 引数、URL、Scope の形式が不正 |
| 3 | ファイルまたは履歴 ID が無い |

`--json` は受け付けますが、出力は付けても付けなくても同じです。`--version` は `--help` より先に判定されます。

## エラーコード

| code | 終了 | いつ起きるか |
| --- | --- | --- |
| `INVALID_ARGUMENT` | 2 | 未知の引数、必須の不足、コマンドに使えないオプション、範囲外の数値 |
| `INVALID_URL` | 2 | `--url` が URL ではない、または `http` と `https` 以外 |
| `INVALID_SCOPE` | 2 | Scope ファイルが JSON ではない、またはルールの形式が不正 |
| `FILE_NOT_FOUND` | 3 | ログ、リクエスト、Scope のいずれかが無い |
| `LOG_NOT_FOUND` | 3 | `log show` の ID がファイルに無い |
| `INVALID_FILE` | 1 | 指定がディレクトリなど通常ファイルではない |
| `FILE_TOO_LARGE` | 1 | ログまたは Scope が 64 MiB を超える。リクエストは 8 MiB を超える |
| `LOG_READ_FAILED` | 1 | ログの形式が違う、または読み取れない |
| `INVALID_ID` | 1 | 履歴 ID が 1 未満、整数ではない、重複している、または次の ID を作れない |
| `SCOPE_TIMEOUT` | 1 | Scope の正規表現に約 0.3 秒を超えてかかり、対象か判定できない。接続せず、ログにも残さない |
| `OUT_OF_SCOPE` | 1 | Scope の外。接続せず、ログにも残さない |
| `LOG_BUSY` | 1 | 同じログの `.lock` がある。送信も待受もしていない |
| `LOG_WRITE_FAILED` | 1 | 送信前ならログを書いていない。送信後なら `data.persisted` が `false`。`listen` の開始前なら待受していない |
| `BIND_FAILED` | 1 | `listen` が待受を開始できなかった |
| `UNSUPPORTED_LOG` | 2 | `listen` の `--log` が `.jsonl`、`.sqlite3`、`.sqlite`、`.db` ではない |
| `REMOTE_BIND` | 2 | `listen` の待受がループバック以外で、`--allow-remote` が無い |
| `SEND_FAILED` | 1 | 接続や応答に失敗した。その記録はログに残っている |
| `CLI_IMPORT_FAILED` | 1 | CLI 本体を読み込めない。リポジトリでは `npm run build:cli` が必要 |
| `CLI_ERROR` | 1 | 実行中の想定外の失敗 |

`LOG_WRITE_FAILED` で `data.persisted` が `false` のとき、リクエストは送られています。履歴 ID は `null` です。同じリクエストを自動再送しません。保存前に中止した場合は `data` 自体がありません。

`LOG_BUSY` のあとプロセスが落ちると `ログファイル.lock` が残ります(エラーメッセージにパスが出ます)。そのログを使うプロセスがすべて終わっていることを確認してから、ロックファイルだけを消します。

## コマンド一覧

引数なし、`commands`、`-h`、`--help`、`--help-json` は、終了コード 0 で次の形を返します。

```json
{"ok":true,"data":{"version":"0.6.2","commands":{},"fields":[],"output":"json","defaultLimit":20,"maxLimit":500,"maxFileMiB":64}}
```

`commands` は各コマンドの書き方、`fields` は `list` と `show` で選べる要約項目です。

### `ytproxy --version`

```json
{"ok":true,"data":{"version":"0.6.2"}}
```

終了コードは 0 です。

### `ytproxy log info --file FILE`

ログのメタデータだけを返します。

| オプション | 必須 | 説明 |
| --- | --- | --- |
| `--file` | はい | Save log の JSON、または `.sqlite` `.sqlite3` `.db` |

```json
{"ok":true,"data":{"format":"json","bytes":1204,"savedAt":"2026-12-17T00:00:00.000Z","total":2}}
```

| フィールド | 型 | 説明 |
| --- | --- | --- |
| `format` | `"json"` または `"sqlite"` | 拡張子で決まる |
| `bytes` | number | ファイルサイズ |
| `savedAt` | string または null | 保存日時。`YYYY-MM-DDT` で始まる文字列だけを UTC の ISO 文字列にする。それ以外は null |
| `total` | number | ファイル内の件数。重複 ID があるファイルは件数を返さず `INVALID_ID` |

### `ytproxy log list --file FILE`

保存順の要約を返します。並びはファイルに書いてある順で、CLI が新しい順へ並べ替えません。GUI の Save log は ID の新しい順、`send` の追記は末尾です。

| オプション | 必須 | 既定 | 説明 |
| --- | --- | --- | --- |
| `--file` | はい | | ログファイル |
| `--method` | | | 英字だけ。大文字小文字は無視し、比較前に大文字へ揃える |
| `--status` | | | 100 以上 599 以下の整数。ステータスが null の行は一致しない |
| `--limit` | | 20 | 1 以上 500 以下 |
| `--offset` | | 0 | 0 始まり。絞り込み後の位置 |
| `--fields` | | 全要約項目 | カンマ区切り。下の要約項目だけを指定できる |

`total` は絞り込み後の件数です。`hasMore` は `offset + 今回の件数 < total` です。

```json
{"ok":true,"data":[{"id":7,"method":"GET","status":200,"failed":false}],"meta":{"total":2,"offset":0,"limit":1,"hasMore":true}}
```

このコマンドは URL、ヘッダー、本文、エラー原文を出しません。

### `ytproxy log show ID --file FILE`

ファイル内の 1 件を返します。ID は 1 以上の整数です。

| オプション | 必須 | 説明 |
| --- | --- | --- |
| `--file` | はい | ログファイル |
| `--fields` | | 要約項目を絞り込む。メッセージ本体は絞り込み後も残る |

要約項目に加え、次を常に返します。

| フィールド | 型 | 説明 |
| --- | --- | --- |
| `url` | string | リクエストの URL |
| `requestText` | string | GUI と同じリクエスト。Cookie と Authorization を含む |
| `responseText` | string | GUI と同じレスポンス |
| `error` | string または null | 通信エラーの原文。HTTP ステータスとは別 |

```sh
ytproxy log show 7 --file agent.json
```

```json
{"ok":true,"data":{"id":7,"method":"GET","status":200,"length":25,"durationMs":30,"protocol":"HTTP/2","source":"proxy","failed":false,"url":"https://example.invalid/private","requestText":"GET /private HTTP/2\nHost: example.invalid\nCookie: session=abc\n\n","responseText":"HTTP/2 200\n\nok","error":null}}
```

存在しない ID は終了コード 3、`LOG_NOT_FOUND` です。

### `ytproxy log stats --file FILE`

絞り込み後の件数です。`--limit` と `--offset` は使えません。

| オプション | 必須 | 説明 |
| --- | --- | --- |
| `--file` | はい | ログファイル |
| `--method` | | `list` と同じ |
| `--status` | | `list` と同じ |

```json
{"ok":true,"data":{"total":2,"byMethod":{"GET":1,"POST":1},"byStatus":{"200":1,"unknown":1},"failed":1}}
```

| フィールド | 説明 |
| --- | --- |
| `byMethod` | 正規化したメソッド名ごとの件数 |
| `byStatus` | ステータスコードの文字列ごとの件数。null は `unknown` |
| `failed` | `error` が null ではない件数。HTTP ステータスとは別に数える |

### `ytproxy send`

Repeater と同じ経路で 1 件送り、結果をログの末尾へ足します。

```sh
ytproxy send --url http://127.0.0.1:8080/echo --request request.txt --log agent.json --scope scope.json
```

| オプション | 必須 | 説明 |
| --- | --- | --- |
| `--url` | はい | 接続先。`http` または `https`。パスとポートはここを使う |
| `--request` | はい | リクエスト本文のファイル。8 MiB まで |
| `--log` | はい | 追記する Save log。無ければ作成する。拡張子で JSON か SQLite を決める |
| `--scope` | はい | Scope の JSON ファイル |
| `--insecure` | | 上流の証明書検証を外す。既定では検証する |

`log` 用の `--file`、`--limit`、`--offset`、`--fields`、`--method`、`--status` は指定できません。

送る前に Scope を見ます。外れていれば終了コード 1、`OUT_OF_SCOPE` で、接続もログ追記もしません。`enabled` が `false` の Scope はすべての URL を対象にします。`enabled` が `true` で有効なルールが 0 件なら、何も送れません。

同じログへの同時実行は、先に取った方が送り、後の方は `LOG_BUSY` で送る前に終了します。

成功:

```json
{"ok":true,"data":{"id":1,"source":"repeater","method":"GET","url":"http://127.0.0.1:8080/echo","status":200,"length":2,"durationMs":4,"protocol":"HTTP/1.1","error":null,"requestText":"GET /echo HTTP/1.1\nHost: 127.0.0.1\n\n","responseText":"HTTP/1.1 200 OK\n\nok","readOnly":false,"log":"agent.json"}}
```

接続失敗は終了コード 1 です。ログには残るので、`data.id` で `log show` できます。

```json
{"ok":false,"error":{"code":"SEND_FAILED","message":"connect ECONNREFUSED 127.0.0.1:9"},"data":{"id":2,"status":null,"error":"connect ECONNREFUSED 127.0.0.1:9","log":"agent.json"}}
```

送信後に保存できないとき:

```json
{"ok":false,"error":{"code":"LOG_WRITE_FAILED","message":"送信処理後にログを保存できませんでした。自動再送しないでください"},"data":{"id":null,"persisted":false,"status":200,"log":"agent.json"}}
```

ID は既存の最大値の次です。空のログなら 1 です。保存後に 64 MiB を超える場合は新しいファイルへ置き換えず、元のログを残します。

## 要約項目

`list` の各要素と、`show` の要約部分です。

| フィールド | 型 | 説明 |
| --- | --- | --- |
| `id` | number | 1 以上の履歴 ID |
| `method` | string | `GET` `HEAD` `POST` `PUT` `DELETE` `CONNECT` `OPTIONS` `TRACE` `PATCH`。それ以外は `OTHER` |
| `status` | number または null | HTTP ステータス |
| `length` | number または null | 応答本文の長さ |
| `durationMs` | number または null | 送信から応答までのミリ秒 |
| `protocol` | string | `HTTP/1.0` `HTTP/1.1` `HTTP/2` `HTTP/2.0` `HTTP/3` `WebSocket`。それ以外は `OTHER` |
| `source` | string | `proxy` `repeater` `intruder` `race` `access` `token`。未知の値は `proxy` |
| `failed` | boolean | `error` が null ではない |
| `label` | string | 色ラベル。`red` `orange` `yellow` `green` `blue` `purple` `gray`。付いていなければ空文字 |
| `note` | string | その通信のメモ。最大 2000 文字。無ければ空文字 |

## リクエストファイル

GUI の Repeater に貼るテキストと同じです。改行は `\n` に揃えます。空行のあとが本文です。

```http
POST /echo HTTP/1.1
Host: 127.0.0.1
Cookie: session=abc
Content-Type: application/json

{"ping":true}
```

| 項目 | 扱い |
| --- | --- |
| リクエスト行 | `HTTP/1.0` と `HTTP/1.1` は HTTP/1、`HTTP/2` と `HTTP/2.0` は HTTP/2。それ以外は送る前に失敗し、その失敗をログへ残す |
| 接続先 | `--url` のホストとポート。`Host` ヘッダーでは接続先を変えない |
| 記録する `url` | `--url` のオリジンに、リクエスト行のパスとクエリを足した URL。Copy URL と `log show` の `url` はこれを返す |
| `Content-Length` | 本文のバイト数で付け直す |
| `Transfer-Encoding` と `Content-Encoding` | 送る前に外す |
| HTTP/2 | `https` のときだけ送れる。平文の HTTP/2 は失敗としてログへ残す |
| 本文 | UTF-8。ファイル全体は 8 MiB まで |

## Scope ファイル

```json
{
  "enabled": true,
  "rules": [
    { "enabled": true, "host": "127\\.0\\.0\\.1", "path": "" }
  ]
}
```

| フィールド | 制約 |
| --- | --- |
| `enabled` | boolean。必須 |
| `rules` | 配列。32 件まで |
| `rules[].enabled` | boolean |
| `rules[].host` | 300 文字までの文字列。ホスト名全体に、大文字小文字を無視して一致させる |
| `rules[].path` | 300 文字までの文字列。パスとクエリへの部分一致 |

空文字は、その項目をすべて一致とみなします。`*` と `?` だけを含む不正な正規表現は、任意文字列のパターンとして扱います。ホストの `example.com` は正規表現なので、ドットは任意の 1 文字に一致します。完全一致にするときは `example\.com` と書きます。

GUI の Repeater は Scope を見ません。CLI の `send` は見ます。

## ログファイル

GUI の Save log と同じ `webproxy-log` バージョン 1 です。

JSON:

```json
{"kind":"webproxy-log","version":1,"savedAt":"2026-12-17T00:00:00.000Z","items":[]}
```

SQLite は拡張子 `.sqlite`、`.sqlite3`、`.db` です。どちらも読み込み上限は 64 MiB で、WebSocket のフレームは含みません。握手の HTTP だけが 1 件の履歴になります。拡張子 `.jsonl` は、この JSON を 1 つにしたものか、1 行に 1 件の通信を書いた JSONL として開けます。`send` の出力行 `{"ok":true,"data":...}` も 1 件として読めます。

`send` が足す `source` は `repeater` です。`listen` が残す `source` は `proxy` です。同じ ID の途中経過と完了は 1 件にまとめます。ファイルのモードは `0600` です。

### `ytproxy listen --log FILE`

CLI が待受プロキシを起動し、通った通信をログへ残します。アプリは起動していなくて構いません。すでに同じポートでアプリが待っているときは、続くポートへ移ることがあります。実際の待受は、開始時に出す JSON の `port` です。

```sh
ytproxy listen --log agent.jsonl --port 8080
```

| オプション | 必須 | 説明 |
| --- | --- | --- |
| `--log` | はい | 記録先。拡張子は `.jsonl` か `.sqlite3`(`.sqlite`、`.db`)。無ければ作成する。あるときは既存の最大 ID の次から続ける。`.json` は指定できない |
| `--host` | | 待受 IP。省略時は設定ファイル、無ければ `127.0.0.1` |
| `--port` | | 待受ポート。0 から 65535。省略時は設定ファイル、無ければ `8080`。`0` は空いているポート |
| `--insecure` | | 上流の証明書検証を外す。省略時は設定ファイルに従い、既定では検証する |
| `--allow-remote` | | ループバック以外の待受を許可する |
| `--ca-dir` | | CA と `settings.json` のディレクトリ。省略時はアプリと同じ保存場所 |

開始できると、標準出力へ JSON を 1 行出して待ち続けます。

```json
{"ok":true,"data":{"host":"127.0.0.1","port":8080,"log":"agent.jsonl","caCert":"/Users/me/Library/Application Support/ytProxy/ca-cert.pem"}}
```

`caCert` は証明書のパスです。秘密鍵は出しません。HTTPS を見るクライアントは、この CA を信頼するか、プロキシ経由で `http://ytproxy/` から取得します。OS の証明書ストアには入れません。

通信は 1 件ずつログへ足します。`.jsonl` は 1 行に 1 件で、通信の進み具合に合わせて同じ ID が複数行になることがあります。読むときは最後の行を 1 件として扱います。SQLite は同じ ID の行を更新します。開始時に、Save log と同じ JSON で書かれた `.jsonl` は 1 行 1 件へ書き直します。ログが 64 MiB に達すると、それ以降は記録せず標準エラーへ知らせます。プロキシは止めません。

記録中は同じログの `.lock` を持ちます。`send` は `LOG_BUSY` になります。`log list` と `log show` は読めます。止めるときは SIGINT か SIGTERM です。止めたあともログは残ります。Intercept は画面が無いので使いません。Match & Replace は設定ファイルのルールを使います。1 回の置換に約 0.3 秒を超えてかかるルールは止め、標準エラーへ知らせて、そのルールだけ置換せずに流します。Scope は記録を絞りません。GUI の履歴と同じく、通った通信をすべて残します。

開始後に保存できなくなったときは、標準エラーへ理由を出して終了コード 1 で止まります。標準出力の開始行は出し直しません。

## エージェントの手順

1. `log list` で ID、メソッド、ステータス、失敗の有無を見る。
2. 開く ID だけ `log show` する。セッション ID と資格情報はここに入る。
3. 送るときは、その `requestText` をファイルに書き、`--url` と `--scope` と `--log` を付けて `send` する。一覧の出力から Cookie を組み立て直さない。
4. `SEND_FAILED` は `data.id` を `log show` して原因を読む。
5. `persisted` が `false` のときは再送しない。
6. `OUT_OF_SCOPE` の URL は Scope を直すまで送らない。
7. ブラウザや他のクライアントの通信を残すときは `listen --log` を起動し、開始行の `host` と `port` をクライアントのプロキシにする。止めたあと `log list` と `log show` で読む。

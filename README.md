# ytProxy

0.4.1 です。手元の Mac で動かす、手動診断用のローカル HTTP プロキシです。

待受の初期値は `127.0.0.1:8080` です。Settings から IP アドレスとポートを変えられます。指定したポートが使用中なら、続く 10 ポートまで順に試します。実際の待受はウィンドウ上部に出ます。ループバック以外のアドレスを選ぶと、Mac の外から届くことを確認してから待受を変えます。上流の証明書検証、Intercept、Scope、Match & Replace、パッシブスキャンは Settings に残り、次回の起動に引き継がれます。

## 画面

- Proxy。通信を新しい順に並べます。絞り込み、本文検索、Intercept、右クリックメニューはここです。
- Target。同じ履歴をドメインごとに分けます。`http` と `https`、標準でないポートは別のドメインです。行を選ぶと、その通信のリクエストとレスポンスを表示します。
- Repeater。履歴から送るか、自分で書いたリクエストを直接送れます。リクエスト行に書いた版で送ります。届いたレスポンスは、次に Send を押すまで残ります。
- Intruder。`§` で囲んだ位置に、自分で用意したペイロードを送ります。
- Race。履歴から 1 件ずつ追加し、並べてからまとめて送ります。別々の接続で同時に送る、1 本の接続で順に送る、最後のバイトを揃えて送る、から選べます。1 回は 20 件までです。
- Passive scan。履歴に残った通信から、API キーやトークン、セキュリティヘッダと Cookie の問題を探します。初期状態はオフです。
- Open Browser。プロキシ経由の専用 Chromium です。Basic 認証を求められたときは、その場でユーザー名とパスワードを入れられます。

## できること

- HTTP/1.1 と HTTP/2 の中継。上流が ALPN で選んだプロトコルだけを、クライアント側にも使います。HTTP/1 と HTTP/2 の変換はしません。
- HTTP history。通信はテンポラリの SQLite に新しい順で残し、件数の上限はありません。メソッド、ステータス、拡張子、MIME、本文の検索で絞り込めます。同じ通信の更新は 1 件にまとまります。終了するとファイルごと消えます。
- 履歴の右クリック。Send to Repeater、Send to Intruder、Send to Race、Copy URL、リクエストとレスポンスのコピー、Open log、Save log、Clear history があります。Save log は JSON です。拡張子が `.sqlite`、`.sqlite3`、`.db` のときは SQLite です。Open log は、そのファイルを今の履歴として開き直します。履歴が残っているときは、置き換える前に確認します。パッシブスキャンがオンなら、開いた通信も見ます。WebSocket の保存ログに入るのは握手の HTTP です。Settings では、履歴のリクエストとレスポンスを上下に並べて同時に表示できます。
- Scope。ホストとパスの正規表現で対象を決め、履歴の表示、Intercept、Intruder の送信先に使います。
- Match & Replace。リクエストとレスポンスのヘッダや本文を、Intercept の前に正規表現で置換します。Intercept がオフでも動きます。
- Intercept。リクエストとレスポンスを別々に止め、Forward または Drop できます。止まっているものをまとめて流す Forward all があります。初期状態はオフです。
- Intruder の送り方は Sniper、Battering ram、Pitchfork、Cluster bomb です。ペイロードはリスト、数値、日付です。接頭辞、接尾辞、URL エンコード、Base64 を順にかけられます。リストはテキストファイルから 1 行 1 件で読み込めます。送り方は 1 件ずつ、または並列です。1 回の攻撃は 5000 件までです。
- Race。同じ宛先なら 1 本の接続で順に送れます。最後のバイトを揃える送信では、HTTP/2 は 1 本の接続、HTTP/1.1 は接続ごとに最後の 1 バイトです。各結果は履歴に Race として残ります。
- Repeater、Intruder、Race では、開いているリクエストとレスポンスを検索できます。大文字と小文字は区別しません。一致はすべて色が付き、今いる一致は明るい色です。前と次、または Enter と Shift+Enter で移動します。一致が 1 件でも、その位置まで移ります。Pretty と Hex では、その表示上の文字を探します。リクエストを編集したまま検索しても、カーソルと選択は残ります。一度に目立たせる一致は 2000 件までで、それを超えると件数は `2000+` です。
- WebSocket。HTTP/1.1 の Upgrade と、相手が対応しているときの HTTP/2 extended CONNECT を中継します。対応していない相手では、ブラウザが開き直す HTTP/1.1 の接続を中継します。メッセージは、その握手の履歴を開くと流れます。1 接続あたり 1000 件まで、1 件の表示は 64KB までです。
- パッシブスキャン。同じドメインの同じヘッダ問題は 1 件にまとめ、結果はドメインごとに並びます。選ぶとその通信のリクエストとレスポンスを表示します。WebSocket のフレームは見ません。新しいリクエストは出しません。
- 他のブラウザ。プロキシを ytProxy の待受に向け、`http://ytproxy/` を開くと CA 証明書をダウンロードできます。

専用ブラウザは QUIC を無効にしています。HTTP/3 のサイトは TCP の HTTP/2 に落ちます。HTTP/2 自体は無効にしません。

## まだないもの

パスの自動探索、Collaborator、プラグイン、クローラ、レポート、Decoder、Comparer は入っていません。攻撃用の定型ペイロードもありません。

## 起動

Node.js 25 で動作を確認しています。

```sh
npm install
npm run dev
```

`npm test` で中継のテスト、`npm run typecheck` で型チェックを実行します。

`npm run pack` で、Apple Silicon と Intel 向けの `ytProxy.app` と dmg を `~/ytProxy-release` に作ります。Node.js はアプリに含まれます。メニュー名は ytProxy です。外付けボリューム上で作ると AppleDouble ファイルが署名を壊すため、出力先はホームディレクトリです。

このマシンにある証明書は開発用です。他の Mac へ配るには、Developer ID での署名と公証が別途必要です。配布する dmg の署名は ad-hoc で、公証はしていません。

## 証明書

初回起動時に CA を作り、次の場所へ保存します。秘密鍵のモードは `0600` です。

```text
~/Library/Application Support/ytProxy/ca-cert.pem
~/Library/Application Support/ytProxy/ca-key.pem
```

この CA を信頼するのは、最初は専用ブラウザのセッションだけです。OS の証明書ストアには自動では入れません。

他のブラウザで HTTPS を見るときは、そのブラウザのプロキシを ytProxy の待受に向け、`http://ytproxy/` を開きます。`/cert` は `ytproxy-ca.cer`、`/cert.pem` は PEM です。秘密鍵は配りません。Chrome と Safari は macOS のキーチェーンを共有するので、そこに入れて信頼すると、そのユーザーの他のアプリからもこの CA が信頼されます。Firefox はブラウザ自身のストアに読み込みます。`curl` では保存済みの証明書を直接渡せます。

```sh
curl -x http://127.0.0.1:8080 \
  --cacert "$HOME/Library/Application Support/ytProxy/ca-cert.pem" \
  https://example.com
```

上流の証明書は検証します。名前が合わない証明書や、この CA が発行していない証明書は専用ブラウザでも拒否します。

## メッセージの扱い

HTTP/1.1 で編集していないリクエストは、受信したバイト列を上流へ渡します。例外は、absolute-form のリクエスト行を origin-form に直すことと、`Proxy-Connection`、`Proxy-Authorization`、`Expect: 100-continue` を除くことです。

編集したメッセージは組み直します。本文の長さに合わせて `Content-Length` を付け、`Content-Encoding` と `Transfer-Encoding` は外します。画面のテキストは復号した表示で、改行は `\n` です。

バイナリや、表示用の上限を超えて切れた本文は編集できません。Forward はそのとき受信したバイト列を送ります。表示用の上限は 512KB、Intercept で溜める上限は 8MB です。それを超えるメッセージは Intercept せずに流します。

HTTP/2 は Node.js の HTTP/2 実装が通す範囲だけを扱います。画面では `GET /path HTTP/2` のような行と `Host` で編集します。Repeater と Intruder は、その行に書いた版で送ります。`HTTP/1.1` にすれば、相手が HTTP/2 に対応していても HTTP/1.1 です。平文の HTTP/2 は送れません。

## 構成

| 場所 | 役割 |
| --- | --- |
| `src/proxy` | 待受、証明書、HTTP/1.1、HTTP/2、`http://ytproxy/`。utility process で動きます |
| `src/main` | ウィンドウ、CA の保存、専用ブラウザ、履歴 |
| `src/features` | パッシブスキャンと、ドメインごとの一覧。中継のソケットには触れません |
| `src/preload` | 描画プロセスへ渡す限定された API |
| `src/renderer` | Proxy、Target、Repeater、Intruder、Race、Passive scan、Settings、ブラウザの操作部 |
| `tests` | パーサとプロキシのテスト |

描画プロセスは sandbox され、Node.js を直接は使いません。プロキシのポートが自分で返すのは `http://ytproxy/` の証明書ページだけで、設定や履歴の操作 API は出しません。

## ライセンス

このリポジトリのコードは MIT License です。全文は `LICENSE` にあります。同梱する node-forge は、BSD ライセンスの条件で使っています。

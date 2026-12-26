import { createTimeLimit } from '../proxy/regex-guard.js'
import { splitEditorMessage } from '../shared/editor-message.js'
import { extractToken, findTokenNames, insertToken, tokenProblem, tokenRequest, type TokenSource, type TokenTest } from '../shared/token.js'
import { needsScope, type RepeatResult, type RepeatSource } from '../shared/types.js'

type Message = { url: string; requestText: string }
type Fetched = TokenTest & { responseText: string }

export type TokenSender = {
  send(input: Message & { source: RepeatSource }, token: TokenSource | null): Promise<RepeatResult>
  // 取得だけを試す。target は、Cookie を合わせる相手。送るのは取得元だけなので、Scope も取得元だけを見る。
  test(target: Message & { source: RepeatSource }, token: TokenSource | null): Promise<TokenTest>
}

export function createTokenSender(deps: {
  send: (input: Message & { source: RepeatSource }) => Promise<RepeatResult>
  inScope: (url: string) => boolean
}): TokenSender {
  const timed = createTimeLimit()
  let tail: Promise<unknown> = Promise.resolve()

  // 取り直すと前のトークンが無効になるサイトがある。取得から送信までを、ほかの送信と混ぜない。
  function inTurn<T>(run: () => Promise<T>): Promise<T> {
    const turn = tail.then(run)
    tail = turn.catch(() => {})
    return turn
  }

  async function fetchToken(target: Message, token: TokenSource): Promise<Fetched> {
    const result = await deps.send({ url: token.url, requestText: tokenRequest(token, target), source: 'token' })
    const { responseText } = result
    if (!result.ok) return { ok: false, error: `取得元に送れませんでした: ${result.error ?? ''}`, candidates: [], responseText }
    const names = timed(() => findTokenNames(responseText))
    const candidates = names.done ? names.value : []
    const found = timed(() => extractToken(responseText, token))
    if (!found.done) return { ok: false, error: '抜き出しに時間がかかりすぎるので止めました。正規表現の繰り返しの入れ子を減らしてください', candidates, responseText }
    if (found.value.ok) return { ...found.value, candidates, responseText }
    const location = splitEditorMessage(responseText).headers.find((header) => header.name.toLowerCase() === 'location')?.value
    return { ok: false, error: `${found.value.error} (応答 ${result.status ?? ''}${location ? `、転送先 ${location}` : ''})`, candidates, responseText }
  }

  return {
    send: (input, token) =>
      inTurn(async () => {
        const failure = (error: string): RepeatResult => ({ ok: false, protocol: '', status: null, responseText: '', error, durationMs: 0, tokenFailed: true })
        const problem = tokenProblem(token)
        if (problem || !token) return failure(`送っていません。${problem}`)
        if (needsScope(input.source)) {
          if (!deps.inScope(input.url)) return failure('Scope の外なので送りません')
          if (!deps.inScope(token.url)) return failure('トークンの取得元が Scope の外なので送りません')
        }
        const fetched = await fetchToken(input, token)
        if (!fetched.ok) return failure(`送っていません。${fetched.error}`)
        const requestText = insertToken(token, input, fetched.value, fetched.responseText)
        return { ...(await deps.send({ url: input.url, requestText, source: input.source })), sentText: requestText, token: fetched.value }
      }),
    test: (target, token) =>
      inTurn(async (): Promise<TokenTest> => {
        const problem = tokenProblem(token)
        // 名前が空でも一度取りに行けば、候補を出せる。
        const searching = token?.kind === 'name' && !token.pattern.trim() && token.url.trim() && token.requestText.trim()
        if (!token || (problem && !searching)) return { ok: false, error: problem ?? '', candidates: token?.candidates ?? [] }
        if (needsScope(target.source) && !deps.inScope(token.url)) return { ok: false, error: '取得元が Scope の外なので送っていません', candidates: token.candidates }
        const { responseText: _, ...result } = await fetchToken(target, token)
        return searching && result.candidates.length > 0 ? { ok: false, error: '名前を候補から選んでください', candidates: result.candidates } : result
      }),
  }
}

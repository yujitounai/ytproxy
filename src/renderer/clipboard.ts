import { curlCommand } from '@shared/curl'
import { TOKEN_MARK } from '@shared/token'

export async function copyText(value: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(value)
    return
  } catch {
    // クリップボード API が使えない描画プロセスでは、選択範囲のコピーに戻す。
  }
  const area = document.createElement('textarea')
  area.value = value
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.left = '-9999px'
  document.body.appendChild(area)
  area.select()
  const copied = document.execCommand('copy')
  area.remove()
  if (!copied) throw new Error('copy failed')
}

// 結果として画面に出す文を返す。
export async function copyCurl(input: { url: string; requestText: string; insecure: boolean }): Promise<string> {
  const made = curlCommand(input)
  if (!made.ok) return `curl にできません: ${made.error}`
  try {
    await copyText(made.command)
  } catch {
    return 'curl コマンドをコピーできませんでした'
  }
  if (input.requestText.includes(TOKEN_MARK)) return `curl コマンドをコピーしました。${TOKEN_MARK} は、使う前にトークンへ書き換えてください`
  return made.bodyMissing
    ? 'curl コマンドをコピーしました。本文は文字にできないので入っていません。body.bin に用意してください'
    : 'curl コマンドをコピーしました'
}

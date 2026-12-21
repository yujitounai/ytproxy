#!/usr/bin/env node
import { readFileSync } from 'node:fs'

function fail(code, message) {
  process.exitCode = 1
  console.log(JSON.stringify({ ok: false, error: { code, message } }))
}

async function main() {
  let cli
  try {
    cli = await import('../out/cli/cli/index.js')
  } catch {
    return fail('CLI_IMPORT_FAILED', 'CLI を読み込めませんでした。リポジトリから使うときは Node.js 24 以上で npm run build:cli を実行してください')
  }
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const result = await cli.run(process.argv.slice(2), version)
  process.exitCode = result.exit
  if (!result.printed) process.stdout.write(JSON.stringify(result.body) + '\n')
}

main().catch(() => fail('CLI_ERROR', 'CLI の実行中に予期しないエラーが発生しました'))

import { execFileSync } from 'node:child_process'
import { accessSync, chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

const MARK_START = '# >>> ytProxy CLI >>>'
const MARK_END = '# <<< ytProxy CLI <<<'

export type CliInstall = {
  command: string
  onPath: boolean
  pathDir: string | null
}

export function absoluteLauncher(platform: NodeJS.Platform, execPath: string, scriptPath: string): string {
  if (platform === 'win32') {
    const quote = (value: string) => `"${value.replaceAll('"', '""')}"`
    return `@echo off\r\nrem ytProxy CLI\r\nset ELECTRON_RUN_AS_NODE=1\r\n${quote(execPath)} ${quote(scriptPath)} %*\r\n`
  }
  return `#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec ${shellQuote(execPath)} ${shellQuote(scriptPath)} "$@"\n`
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

export function ownedLauncher(target: string): boolean {
  const normalized = target.replaceAll('\\', '/')
  return normalized.includes('ytProxy.app/') || /(?:^|\/)ytProxy\/bin\/ytproxy(?:\.cmd)?$/.test(normalized)
}

export function macPathCandidates(texts: string[]): string[] {
  const dirs = ['/usr/local/bin', '/opt/homebrew/bin']
  for (const text of texts) {
    for (const line of text.split(/\r?\n/)) {
      const dir = line.trim()
      if (dir.startsWith('/')) dirs.push(dir)
    }
  }
  return [...new Set(dirs)]
}

export function readMacPathFiles(): string[] {
  const texts: string[] = []
  try {
    texts.push(readFileSync('/etc/paths', 'utf8'))
  } catch {
    // 標準の PATH 定義が無い環境では、既定の候補だけを試す。
  }
  try {
    for (const name of readdirSync('/etc/paths.d')) {
      try {
        texts.push(readFileSync(join('/etc/paths.d', name), 'utf8'))
      } catch {
        // 読めない定義は飛ばす。
      }
    }
  } catch {
    // paths.d が無い場合もある。
  }
  return macPathCandidates(texts)
}

export function mergeWindowsPath(current: string, dir: string): string | null {
  const parts = current.split(';').map((part) => part.trim()).filter(Boolean)
  if (parts.some((part) => part.toLowerCase() === dir.toLowerCase())) return null
  return [...parts, dir].join(';')
}

export function parseRegPath(output: string): { type: 'REG_SZ' | 'REG_EXPAND_SZ'; value: string } | null {
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*Path\s+(REG_SZ|REG_EXPAND_SZ)\s+(.*)$/.exec(line)
    if (match?.[1] === 'REG_SZ' || match?.[1] === 'REG_EXPAND_SZ') return { type: match[1], value: match[2] ?? '' }
  }
  return null
}

export function ensureShellPath(current: string, dir: string): string | null {
  if (current.includes(MARK_START)) return null
  const prefix = current.length === 0 || current.endsWith('\n') ? current : `${current}\n`
  // 既存のコマンドより優先させないよう、PATH の末尾へ足す。
  const quoted = dir.replace(/[\\"$`]/g, '\\$&')
  return `${prefix}${MARK_START}\nexport PATH="$PATH:${quoted}"\n${MARK_END}\n`
}

// 使っているシェルの設定ファイルだけを書く。分からないシェルには触れない。
export function shellStartupFiles(shell: string, home: string): string[] {
  const name = basename(shell)
  if (name === 'zsh') return [join(home, '.zprofile'), join(home, '.zshrc')]
  if (name === 'bash') return [join(home, '.bash_profile'), join(home, '.bashrc')]
  return []
}

export type CliChoice = 'install' | 'skip'

export function readCliChoice(file: string): CliChoice | null {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { choice?: unknown }
    return parsed.choice === 'install' || parsed.choice === 'skip' ? parsed.choice : null
  } catch {
    return null
  }
}

export function writeCliChoice(file: string, choice: CliChoice): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ choice }) + '\n', { mode: 0o600 })
}

export function installPackagedCli(input: {
  platform: NodeJS.Platform
  execPath: string
  resourcesPath: string
  userData: string
  home: string
  shell: string
  pathDirs: string[]
}): CliInstall {
  const script = join(input.resourcesPath, 'app', 'bin', 'ytproxy.js')
  if (!existsSync(script)) throw new Error('CLI がアプリに含まれていません')
  const binDir = join(input.userData, 'bin')
  mkdirSync(binDir, { recursive: true, mode: 0o700 })
  const name = input.platform === 'win32' ? 'ytproxy.cmd' : 'ytproxy'
  const launcher = join(binDir, name)
  writeFileSync(launcher, absoluteLauncher(input.platform, input.execPath, script), { mode: 0o755 })
  if (input.platform !== 'win32') chmodSync(launcher, 0o755)

  const place = (dir: string) => input.platform === 'win32' ? placeWindowsCommand(dir, name, launcher) : placeLink(dir, name, launcher)
  for (const dir of input.pathDirs) {
    if (place(dir) === 'linked') return { command: 'ytproxy', onPath: true, pathDir: dir }
  }
  const homeBin = join(input.home, 'bin')
  mkdirSync(homeBin, { recursive: true, mode: 0o755 })
  if (place(homeBin) !== 'linked') return { command: launcher, onPath: false, pathDir: null }
  if (input.platform !== 'win32') {
    const files = shellStartupFiles(input.shell, input.home)
    // 設定を書けないシェルでは PATH に載せず、フルパスで案内する。
    if (files.length === 0) return { command: join(homeBin, name), onPath: false, pathDir: null }
    for (const file of files) {
      const current = existsSync(file) ? readFileSync(file, 'utf8') : ''
      const next = ensureShellPath(current, homeBin)
      if (next !== null) writeFileSync(file, next, { mode: 0o644 })
    }
  }
  return { command: 'ytproxy', onPath: false, pathDir: homeBin }
}

export function placeWindowsCommand(dir: string, name: string, source: string): 'linked' | 'busy' | 'failed' {
  try {
    accessSync(dir, constants.W_OK)
  } catch {
    return 'failed'
  }
  const dest = join(dir, name)
  try {
    if (existsSync(dest) && !readFileSync(dest, 'utf8').includes('rem ytProxy CLI')) return 'busy'
    copyFileSync(source, dest)
    return 'linked'
  } catch {
    return 'failed'
  }
}

export function placeLink(dir: string, name: string, target: string): 'linked' | 'busy' | 'failed' {
  try {
    accessSync(dir, constants.W_OK)
  } catch {
    return 'failed'
  }
  const dest = join(dir, name)
  try {
    const stat = lstatSync(dest, { throwIfNoEntry: false })
    if (stat && !stat.isSymbolicLink()) return 'busy'
    if (stat?.isSymbolicLink()) {
      const current = readlinkSync(dest)
      if (current === target) return 'linked'
      if (!ownedLauncher(current)) return 'busy'
      unlinkSync(dest)
    }
    symlinkSync(target, dest)
    return 'linked'
  } catch {
    return 'failed'
  }
}

export function addWindowsUserPath(dir: string): void {
  let current = ''
  let type: 'REG_SZ' | 'REG_EXPAND_SZ' = 'REG_EXPAND_SZ'
  try {
    const output = execFileSync('reg', ['query', 'HKCU\\Environment', '/v', 'Path'], { encoding: 'utf8' })
    const parsed = parseRegPath(output)
    if (parsed) {
      current = parsed.value
      type = parsed.type
    }
  } catch {
    // Path が未作成なら、このディレクトリだけで作る。
  }
  const next = mergeWindowsPath(current, dir)
  if (!next) return
  execFileSync('reg', ['add', 'HKCU\\Environment', '/v', 'Path', '/t', type, '/d', next, '/f'], { stdio: 'ignore' })
}

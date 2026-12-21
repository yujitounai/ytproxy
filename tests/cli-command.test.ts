import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { absoluteLauncher, ensureShellPath, installPackagedCli, macPathCandidates, mergeWindowsPath, ownedLauncher, parseRegPath, placeWindowsCommand, readCliChoice, writeCliChoice } from '../src/main/cli-command.js'

const dirs: string[] = []
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'ytproxy-cli-command-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function layout(root: string) {
  const resources = join(root, 'resources')
  const userData = join(root, 'userData')
  const home = join(root, 'home')
  const pathDir = join(root, 'path')
  mkdirSync(join(resources, 'app', 'bin'), { recursive: true })
  writeFileSync(join(resources, 'app', 'bin', 'ytproxy.js'), '')
  mkdirSync(userData, { recursive: true })
  mkdirSync(home, { recursive: true })
  mkdirSync(pathDir, { recursive: true })
  return { resources, userData, home, pathDir }
}

it('links ytproxy into a writable terminal directory without changing the shell startup files', () => {
  const root = scratch()
  const { resources, userData, home, pathDir } = layout(root)
  const installed = installPackagedCli({
    platform: 'darwin',
    execPath: '/Applications/ytProxy.app/Contents/MacOS/ytProxy',
    resourcesPath: resources,
    userData,
    home,
    shell: '/bin/zsh',
    pathDirs: [pathDir],
  })
  expect(installed).toEqual({ command: 'ytproxy', onPath: true, pathDir })
  expect(readlinkSync(join(pathDir, 'ytproxy'))).toBe(join(userData, 'bin', 'ytproxy'))
  expect(readFileSync(join(userData, 'bin', 'ytproxy'), 'utf8')).toContain("exec '/Applications/ytProxy.app/Contents/MacOS/ytProxy'")
  expect(existsSync(join(home, '.zshrc'))).toBe(false)
  expect(existsSync(join(home, 'bin'))).toBe(false)
})

it('keeps a foreign command and adds the home bin to new shells once', () => {
  const root = scratch()
  const { resources, userData, home, pathDir } = layout(root)
  symlinkSync('/opt/custom/ytproxy', join(pathDir, 'ytproxy'))
  const input = {
    platform: 'darwin' as const,
    execPath: '/Applications/ytProxy.app/Contents/MacOS/ytProxy',
    resourcesPath: resources,
    userData,
    home,
    shell: '/bin/zsh',
    pathDirs: [pathDir],
  }
  expect(installPackagedCli(input)).toMatchObject({ command: 'ytproxy', onPath: false, pathDir: join(home, 'bin') })
  expect(readlinkSync(join(pathDir, 'ytproxy'))).toBe('/opt/custom/ytproxy')
  const profile = readFileSync(join(home, '.zprofile'), 'utf8')
  expect(profile).toContain(`export PATH="$PATH:${join(home, 'bin')}"`)
  expect(installPackagedCli(input))
  expect(readFileSync(join(home, '.zprofile'), 'utf8')).toBe(profile)
})

it('replaces an older app symlink and leaves another program in place', () => {
  const root = scratch()
  const { resources, userData, home, pathDir } = layout(root)
  symlinkSync('/Applications/Old ytProxy.app/Contents/MacOS/ytproxy', join(pathDir, 'ytproxy'))
  const installed = installPackagedCli({
    platform: 'darwin',
    execPath: '/Applications/ytProxy.app/Contents/MacOS/ytProxy',
    resourcesPath: resources,
    userData,
    home,
    shell: '/bin/zsh',
    pathDirs: [pathDir],
  })
  expect(installed.onPath).toBe(true)
  expect(readlinkSync(join(pathDir, 'ytproxy'))).toBe(join(userData, 'bin', 'ytproxy'))
  expect(ownedLauncher('/Applications/ytProxy.app/Contents/MacOS/ytproxy')).toBe(true)
  expect(ownedLauncher('/opt/homebrew/bin/ytproxy')).toBe(false)
})

it('quotes launcher paths and recognizes Windows path entries', () => {
  expect(absoluteLauncher('darwin', "/Apps/O'Hara/ytProxy", '/res/bin/ytproxy.js')).toContain(`'/Apps/O'\\''Hara/ytProxy'`)
  expect(absoluteLauncher('win32', 'C:\\Program Files\\ytProxy.exe', 'C:\\res\\ytproxy.js')).toContain('"C:\\Program Files\\ytProxy.exe"')
  expect(mergeWindowsPath('C:\\bin', 'C:\\bin')).toBeNull()
  expect(mergeWindowsPath('C:\\bin', 'D:\\ytProxy\\bin')).toBe('C:\\bin;D:\\ytProxy\\bin')
  expect(parseRegPath('    Path    REG_EXPAND_SZ    %USERPROFILE%\\bin')).toEqual({ type: 'REG_EXPAND_SZ', value: '%USERPROFILE%\\bin' })
  expect(macPathCandidates(['/usr/local/bin\n/usr/bin', '/opt/homebrew/bin\n'])).toEqual(['/usr/local/bin', '/opt/homebrew/bin', '/usr/bin'])
  expect(ensureShellPath('# >>> ytProxy CLI >>>\n', '/tmp/bin')).toBeNull()
})

it('does not overwrite a Windows command that belongs to someone else', () => {
  const root = scratch()
  const dir = join(root, 'path')
  mkdirSync(dir)
  writeFileSync(join(dir, 'ytproxy.cmd'), '@echo off\r\nrem other\r\n')
  writeFileSync(join(root, 'launcher.cmd'), '@echo off\r\nrem ytProxy CLI\r\n')
  expect(placeWindowsCommand(dir, 'ytproxy.cmd', join(root, 'launcher.cmd'))).toBe('busy')
  expect(readFileSync(join(dir, 'ytproxy.cmd'), 'utf8')).toContain('other')
})

it('starts the bundled launcher through a symlink', () => {
  const root = scratch()
  const mac = join(root, 'Contents', 'MacOS')
  mkdirSync(join(root, 'Contents', 'Resources', 'app', 'bin'), { recursive: true })
  mkdirSync(mac, { recursive: true })
  const out = join(root, 'out.txt')
  writeFileSync(join(mac, 'ytProxy'), `#!/bin/sh\nprintf '%s\\n' "$ELECTRON_RUN_AS_NODE" "$1" "$2" > '${out}'\n`)
  chmodSync(join(mac, 'ytProxy'), 0o755)
  writeFileSync(join(mac, 'ytproxy-cli'), readFileSync(new URL('../build/ytproxy.sh', import.meta.url)))
  chmodSync(join(mac, 'ytproxy-cli'), 0o755)
  const link = join(root, 'bin')
  mkdirSync(link)
  symlinkSync(join(mac, 'ytproxy-cli'), join(link, 'ytproxy'))
  const { status } = spawnSync(join(link, 'ytproxy'), ['--version'], { timeout: 5000 })
  expect(status).toBe(0)
  expect(readFileSync(out, 'utf8')).toBe(`1\n${mac}/../Resources/app/bin/ytproxy.js\n--version\n`)
  expect(lstatSync(join(link, 'ytproxy')).isSymbolicLink()).toBe(true)
})

it('writes the startup files of the shell in use, and none for an unknown shell', () => {
  const base = (root: string, shell: string) => {
    const { resources, userData, home, pathDir } = layout(root)
    symlinkSync('/opt/custom/ytproxy', join(pathDir, 'ytproxy'))
    return {
      home,
      input: { platform: 'darwin' as const, execPath: '/Applications/ytProxy.app/Contents/MacOS/ytProxy', resourcesPath: resources, userData, home, shell, pathDirs: [pathDir] },
    }
  }
  const bash = base(scratch(), '/bin/bash')
  expect(installPackagedCli(bash.input)).toMatchObject({ command: 'ytproxy', pathDir: join(bash.home, 'bin') })
  expect(existsSync(join(bash.home, '.bash_profile'))).toBe(true)
  expect(existsSync(join(bash.home, '.zshrc'))).toBe(false)

  const fish = base(scratch(), '/opt/homebrew/bin/fish')
  expect(installPackagedCli(fish.input)).toEqual({ command: join(fish.home, 'bin', 'ytproxy'), onPath: false, pathDir: null })
  expect(existsSync(join(fish.home, '.zshrc'))).toBe(false)
  expect(existsSync(join(fish.home, '.zprofile'))).toBe(false)
})

it('appends the PATH entry and escapes shell characters in the directory', () => {
  const text = ensureShellPath('alias a=b', '/Users/a$b/`x`"y"/bin')
  expect(text).toContain('export PATH="$PATH:/Users/a\\$b/\\`x\\`\\"y\\"/bin"')
  expect(text?.startsWith('alias a=b\n')).toBe(true)
})

it('remembers whether the user agreed to install the CLI', () => {
  const file = join(scratch(), 'data', 'cli-install.json')
  expect(readCliChoice(file)).toBeNull()
  writeCliChoice(file, 'skip')
  expect(readCliChoice(file)).toBe('skip')
  writeCliChoice(file, 'install')
  expect(readCliChoice(file)).toBe('install')
  writeFileSync(file, '{"choice":"maybe"}')
  expect(readCliChoice(file)).toBeNull()
})

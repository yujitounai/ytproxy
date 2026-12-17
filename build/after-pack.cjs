const { execFileSync } = require('node:child_process')
const { existsSync } = require('node:fs')
const path = require('node:path')

module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return
  const script = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'MacOS', 'ytproxy-cli')
  if (!existsSync(script)) return
  execFileSync('codesign', ['--sign', '-', '--force', script], { stdio: 'inherit' })
}

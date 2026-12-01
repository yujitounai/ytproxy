import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createCertificateAuthority, type CertificateAuthority } from '../proxy/certs.js'

export async function loadCertificateAuthority(directory: string): Promise<CertificateAuthority> {
  const certPath = join(directory, 'ca-cert.pem')
  const keyPath = join(directory, 'ca-key.pem')
  try {
    const [certPem, keyPem] = await Promise.all([readFile(certPath, 'utf8'), readFile(keyPath, 'utf8')])
    if (certPem.includes('BEGIN CERTIFICATE') && keyPem.includes('BEGIN RSA PRIVATE KEY')) return { certPem, keyPem }
  } catch {
    // A missing or unreadable store means this is the first launch.
  }
  const created = createCertificateAuthority()
  await mkdir(directory, { recursive: true })
  await writeFile(certPath, created.certPem, { mode: 0o600 })
  await writeFile(keyPath, created.keyPem, { mode: 0o600 })
  return created
}

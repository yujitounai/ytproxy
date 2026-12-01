import net from 'node:net'
import tls from 'node:tls'
import forge from 'node-forge'

export type CertificateAuthority = {
  certPem: string
  keyPem: string
}

type AuthorityMaterial = {
  certificate: ReturnType<typeof forge.pki.certificateFromPem>
  privateKey: unknown
}

const materialCache = new WeakMap<CertificateAuthority, AuthorityMaterial>()

export function createCertificateAuthority(): CertificateAuthority {
  const keys = forge.pki.rsa.generateKeyPair(2048)
  const certificate = forge.pki.createCertificate()
  certificate.publicKey = keys.publicKey
  certificate.serialNumber = positiveSerial()
  certificate.validity.notBefore = daysFromNow(-1)
  certificate.validity.notAfter = daysFromNow(3650)
  const subject = [
    { name: 'commonName', value: 'ytProxy CA' },
    { name: 'organizationName', value: 'ytProxy' },
  ]
  certificate.setSubject(subject)
  certificate.setIssuer(subject)
  certificate.setExtensions([
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
    { name: 'subjectKeyIdentifier' },
  ])
  certificate.sign(keys.privateKey, forge.md.sha256.create())
  return {
    certPem: forge.pki.certificateToPem(certificate),
    keyPem: forge.pki.privateKeyToPem(keys.privateKey),
  }
}

export function issueHostCertificate(authority: CertificateAuthority, host: string): { certPem: string; keyPem: string } {
  const { certificate: caCertificate, privateKey } = materialOf(authority)
  const keys = leafKeys()
  const certificate = forge.pki.createCertificate()
  certificate.publicKey = keys.publicKey
  certificate.serialNumber = positiveSerial()
  certificate.validity.notBefore = daysFromNow(-1)
  certificate.validity.notAfter = daysFromNow(397)
  const commonName = host.length <= 64 ? host : 'ytproxy'
  certificate.setSubject([{ name: 'commonName', value: commonName }])
  certificate.setIssuer(caCertificate.subject.attributes)
  certificate.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames: altNamesFor(host) },
    { name: 'subjectKeyIdentifier' },
  ])
  certificate.sign(privateKey, forge.md.sha256.create())
  return {
    certPem: forge.pki.certificateToPem(certificate),
    keyPem: forge.pki.privateKeyToPem(keys.privateKey),
  }
}

export function hostSecureContext(authority: CertificateAuthority, host: string): tls.SecureContext {
  const issued = issueHostCertificate(authority, host)
  return tls.createSecureContext({ cert: issued.certPem, key: issued.keyPem })
}

// 2048bit RSA 鍵の生成は同期処理で数百 ms〜数秒かかり、その間は全接続が止まる。
// リーフ証明書の鍵は全ホストで使い回し、ホストごとの生成コストをなくす。
let sharedLeafKeys: ReturnType<typeof forge.pki.rsa.generateKeyPair> | null = null
function leafKeys(): ReturnType<typeof forge.pki.rsa.generateKeyPair> {
  sharedLeafKeys ??= forge.pki.rsa.generateKeyPair(2048)
  return sharedLeafKeys
}

function materialOf(authority: CertificateAuthority): AuthorityMaterial {
  const cached = materialCache.get(authority)
  if (cached) return cached
  const material = {
    certificate: forge.pki.certificateFromPem(authority.certPem),
    privateKey: forge.pki.privateKeyFromPem(authority.keyPem),
  }
  materialCache.set(authority, material)
  return material
}

function altNamesFor(host: string): Array<{ type: number; value?: string; ip?: string }> {
  if (net.isIP(host)) return [{ type: 7, ip: host }]
  return [{ type: 2, value: host }]
}

function positiveSerial(): string {
  return `a${forge.util.bytesToHex(forge.random.getBytesSync(16))}`
}

function daysFromNow(days: number): Date {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000)
}

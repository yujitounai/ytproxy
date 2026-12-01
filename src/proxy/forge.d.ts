declare module 'node-forge' {
  interface ForgeCertificate {
    publicKey: unknown
    serialNumber: string
    validity: { notBefore: Date; notAfter: Date }
    subject: { attributes: unknown }
    setSubject(attrs: Array<{ name: string; value: string }>): void
    setIssuer(attrs: unknown): void
    setExtensions(extensions: unknown[]): void
    sign(key: unknown, digest: unknown): void
  }

  interface Forge {
    pki: {
      rsa: {
        generateKeyPair(bits: number): { publicKey: unknown; privateKey: unknown }
      }
      createCertificate(): ForgeCertificate
      certificateToPem(certificate: ForgeCertificate): string
      certificateFromPem(pem: string): ForgeCertificate
      privateKeyToPem(key: unknown): string
      privateKeyFromPem(pem: string): unknown
    }
    md: { sha256: { create(): unknown } }
    util: { bytesToHex(bytes: string): string }
    random: { getBytesSync(count: number): string }
  }

  const forge: Forge
  export default forge
}

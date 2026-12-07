import type { PassiveFinding } from '../../shared/types.js'

export type HostGroup = {
  host: string
  findings: PassiveFinding[]
}

export function groupFindingsByHost(findings: PassiveFinding[]): HostGroup[] {
  const groups = new Map<string, PassiveFinding[]>()
  for (const finding of findings) {
    const host = findingHost(finding.url)
    const list = groups.get(host)
    if (list) list.push(finding)
    else groups.set(host, [finding])
  }
  return [...groups.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([host, items]) => ({ host, findings: items }))
}

export function findingHost(url: string): string {
  try {
    const parsed = new URL(url)
    if (!parsed.hostname) return 'ホスト不明'
    return parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname
  } catch {
    return 'ホスト不明'
  }
}

export function findingPath(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.pathname}${parsed.search}` || '/'
  } catch {
    return url || '/'
  }
}

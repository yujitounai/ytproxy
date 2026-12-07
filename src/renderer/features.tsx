import { PassiveScanView } from './PassiveScanView'
import { TargetView } from './TargetView'

// 本体のタブはここへ足す。プロキシの中継には入れない。
export const workbenchFeatures = [
  { id: 'target', label: 'Target', place: 'after-proxy', Pane: TargetView },
  { id: 'passive-scan', label: 'Passive scan', place: 'tools', Pane: PassiveScanView },
] as const

export type FeaturePaneId = (typeof workbenchFeatures)[number]['id']

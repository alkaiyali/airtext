import type { DeviceKind } from '../types'

export function preferredDevice(): DeviceKind {
  if (typeof window === 'undefined') return 'desktop'
  const coarse = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches
  return coarse || window.innerWidth < 720 ? 'phone' : 'desktop'
}

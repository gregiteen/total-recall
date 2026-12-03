import { useSyncExternalStore } from 'react'

export type DeviceClass = 'phone' | 'tablet' | 'desktop' | 'display'

export function deriveDeviceClass(width: number, coarsePointer: boolean, standalone: boolean): DeviceClass {
  if (width < 640) return 'phone'
  if (standalone && width >= 1200 && (coarsePointer || width >= 1600)) return 'display'
  if (coarsePointer) return 'tablet'
  return 'desktop'
}

const pointer = typeof window.matchMedia === 'function' ? window.matchMedia('(pointer: coarse)') : undefined
const display = typeof window.matchMedia === 'function' ? window.matchMedia('(display-mode: standalone)') : undefined

function subscribe(update: () => void) {
  window.addEventListener('resize', update)
  pointer?.addEventListener('change', update)
  display?.addEventListener('change', update)
  return () => {
    window.removeEventListener('resize', update)
    pointer?.removeEventListener('change', update)
    display?.removeEventListener('change', update)
  }
}

function browserDeviceClass() {
  const iosStandalone = (navigator as Navigator & { standalone?: boolean }).standalone === true
  return deriveDeviceClass(window.innerWidth, !!pointer?.matches, !!display?.matches || iosStandalone)
}

export function useDeviceClass() {
  return useSyncExternalStore(subscribe, browserDeviceClass)
}

export function randomId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
}

let browserId: string | undefined
export function browserDeviceId() {
  if (browserId) return browserId
  const key = 'total-recall-layout-device'
  const stored = localStorage.getItem(key)
  browserId = stored && /^browser-[a-f0-9]{32}$/.test(stored) ? stored : `browser-${randomId()}`
  localStorage.setItem(key, browserId)
  return browserId
}

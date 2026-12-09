import { useEffect, useState } from 'react'
import { activateAppUpdate, checkForAppUpdate, subscribeAppUpdate, type AppUpdateState } from './appUpdate.js'

function useAppUpdateState() {
  const [state, setState] = useState<AppUpdateState>('idle')

  useEffect(() => subscribeAppUpdate(setState), [])

  return state
}

export function AppUpdateControl({ className = '' }: { className?: string }) {
  const state = useAppUpdateState()

  if (state === 'unsupported') return null

  const label = state === 'checking'
    ? '檢查中'
    : state === 'available'
      ? '更新'
      : state === 'updated'
        ? '已更新'
        : state === 'error'
          ? '重試更新'
          : '檢查更新'

  return (
    <button
      type="button"
      className={className}
      onClick={() => void (state === 'available' ? activateAppUpdate() : checkForAppUpdate())}
      disabled={state === 'checking'}
    >
      {label}
    </button>
  )
}

import { useRef, useState } from 'react'
import type { AppUpdate, UpdateError, UpdateProgress } from '../types/domain'
import type { StudioIpc } from './ipc'

const messages: Record<UpdateError, string> = {
  unavailable: '暂时无法获取更新，请检查网络后重试。',
  invalid: '更新信息或安装包未通过验证，请稍后重新检查。',
  busy: '已有更新操作正在进行，请稍后重试。',
  queueActive: '生成队列仍有任务在运行或等待，请在任务结束后重试。',
  stale: '更新版本已变化，请重新检查并确认新版。',
  installFailed: '更新安装失败，请检查磁盘空间和安装权限后重试。',
}

function failure(reason: unknown) {
  const message = typeof reason === 'string' && Object.hasOwn(messages, reason)
    ? messages[reason as UpdateError] : '更新未完成，请稍后重试。'
  return { phase: 'error' as const, message }
}

type State =
  | { phase: 'idle' | 'checking' | 'discarding' | 'current' | 'installing' | 'restarting' }
  | { phase: 'available'; release: AppUpdate }
  | { phase: 'error'; message: string }

// The single-flight guard outlives the dialog. Closing discards a check's result,
// but the native command is still running and must not be issued again yet.
export function useAppUpdate(client: StudioIpc) {
  const [state, setState] = useState<State>({ phase: 'idle' })
  const latest = useRef(state)
  const checking = state.phase === 'checking' || state.phase === 'discarding'
  const locked = state.phase === 'installing' || state.phase === 'restarting'

  function transition(next: State) {
    latest.current = next
    setState(next)
  }

  function dismiss() {
    switch (latest.current.phase) {
      case 'installing': case 'restarting': return false
      case 'checking': case 'discarding': transition({ phase: 'discarding' }); break
      default: transition({ phase: 'idle' })
    }
    return true
  }

  async function check() {
    if (client.preview || latest.current !== state || checking || locked) return
    const request = { phase: 'checking' } as const
    transition(request)
    let next: State
    try {
      const release = await client.checkForUpdate()
      next = release ? { phase: 'available', release } : { phase: 'current' }
    } catch (reason) {
      next = failure(reason)
    }
    transition(latest.current === request ? next : { phase: 'idle' })
  }

  async function install(onProgress: (progress: UpdateProgress) => void) {
    if (client.preview || latest.current !== state || state.phase !== 'available') return
    const request = { phase: 'installing' } as const
    transition(request)
    try {
      await client.installUpdate(state.release.version, (progress) => {
        if (latest.current === request) onProgress(progress)
      })
      transition({ phase: 'restarting' })
    } catch (reason) {
      // Always re-check before trying again: even a failed install can consume the offer.
      transition(failure(reason))
    }
  }

  return { state, checking, locked, check, install, dismiss }
}

export type UpdateController = ReturnType<typeof useAppUpdate>

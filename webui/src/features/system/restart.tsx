/** 重启服务: confirm → POST /system/restart → full-screen overlay polling /system/health until back. */
import { CircleCheck, RotateCw, TriangleAlert } from 'lucide-react'
import { createPortal } from 'react-dom'
import { create } from 'zustand'
import { useNavigate } from 'react-router-dom'
import { api } from '@/api/client'
import { queryClient } from '@/api/query'
import { restartService, type Health } from '@/api/system'
import { Button, Spinner } from '@/components/ui'
import { confirm } from '@/lib/confirm'
import { toast } from '@/lib/toast'
import { errParts } from '../projects/ext'

type Phase = 'idle' | 'restarting' | 'back' | 'slow'

/** Module-level so the overlay survives the page remounting while the app re-syncs after a restart. */
const useRestartStore = create<{ phase: Phase; elapsed: number }>(() => ({ phase: 'idle', elapsed: 0 }))
const setPhase = (phase: Phase) => useRestartStore.setState({ phase })
const setElapsed = (elapsed: number) => useRestartStore.setState({ elapsed })

export function useRestart() {
  const { phase, elapsed } = useRestartStore()

  const start = async () => {
    const ok = await confirm({
      title: '重启 PenPlot 服务？',
      description: '页面会断开大约 30 秒，然后自动重新连接。正在写的任务会中断，重连后可在任务页续写。',
      confirmLabel: '重启',
      destructive: true,
    })
    if (!ok) return
    let before: number | null = null
    try {
      before = (await api.get<Health>('/system/health', { timeoutMs: 3000 })).uptime_s
      await restartService()
    } catch (e) {
      const m = errParts(e, '没能重启服务')
      toast.error(m.title, { description: m.description })
      return
    }
    setPhase('restarting')
    setElapsed(0)
    const t0 = Date.now()
    let sawDown = false
    const tick = async () => {
      const sec = (Date.now() - t0) / 1000
      setElapsed(sec)
      try {
        const h = await api.get<Health>('/system/health', { timeoutMs: 2500, skipAuthHandling: true })
        // back when we saw it go down, or the uptime counter restarted
        if (sawDown || (before != null && h.uptime_s < before)) {
          setPhase('back')
          void queryClient.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'auth' })
          return
        }
      } catch {
        sawDown = true
      }
      if (sec > 120) {
        setPhase('slow')
        return
      }
      setTimeout(tick, 2000)
    }
    setTimeout(tick, 2500)
  }

  const overlay =
    phase === 'idle'
      ? null
      : createPortal(
          <div
            role="alertdialog"
            aria-modal="true"
            aria-live="assertive"
            aria-label="正在重启服务"
            className="mat-thick fixed inset-0 z-[60] flex animate-fade-in flex-col items-center justify-center gap-4 overflow-y-auto p-6 text-center"
          >
            {phase === 'restarting' ? (
              <>
                <Spinner size={40} />
                <h2 className="text-title2 text-label">正在重启，约 30 秒…</h2>
                <p className="text-subheadline tabular-nums text-secondary-label">已等待 {Math.round(elapsed)} 秒，服务恢复后自动重新连接</p>
              </>
            ) : phase === 'back' ? (
              <Recovery onClose={() => setPhase('idle')} />
            ) : (
              <>
                <TriangleAlert className="size-12 text-orange" strokeWidth={1.75} />
                <h2 className="text-title2 text-label">重启时间比预期长</h2>
                <p className="max-w-sm text-subheadline text-secondary-label">设备可能仍在启动，或服务未能恢复。请检查设备电源与网络，或通过 SSH 查看 systemctl status penplot-web。</p>
                <div className="flex gap-2">
                  <Button onClick={() => setPhase('idle')}>关闭</Button>
                  <Button variant="filled" icon={<RotateCw />} onClick={() => location.reload()}>
                    重新加载页面
                  </Button>
                </div>
              </>
            )}
          </div>,
          document.body,
        )

  return { start, overlay, busy: phase !== 'idle' }
}

function Recovery({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate()
  return (
    <>
      <CircleCheck className="size-12 text-green" strokeWidth={1.75} aria-hidden />
      <h2 className="text-title2 text-label">服务已恢复</h2>
      <div className="flex gap-2">
        <Button onClick={onClose}>关闭</Button>
        <Button variant="filled" onClick={() => {
          onClose()
          navigate('/jobs')
        }}>
          打开任务
        </Button>
      </div>
    </>
  )
}

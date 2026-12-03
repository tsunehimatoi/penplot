import { Play, TriangleAlert, X } from 'lucide-react'
import * as React from 'react'
import { useJobActions } from '@/api/jobs'
import type { Job } from '@/api/types'
import { reasonText } from '@/app/live-effects'
import { Button, Card, IconButton } from '@/components/ui'
import { useMachineGate } from '@/features/machine/gate'

const DISMISS_KEY = 'penplot.recoveryDismissed'

export function InterruptedJob({ jobs }: { jobs: Job[] | undefined }) {
  const [dismissed, setDismissed] = React.useState(() => localStorage.getItem(DISMISS_KEY) ?? '')
  const { continueJob } = useJobActions()
  const gate = useMachineGate()
  const last = (jobs ?? [])
    .filter((j) => j.finished_at)
    .sort((a, b) => (b.finished_at ?? 0) - (a.finished_at ?? 0))[0]
  const from = last?.can_retry_from
  if (from == null || last.id === dismissed || Date.now() / 1000 - (last.finished_at ?? 0) > 86400) return null

  return (
    <Card className="flex flex-wrap items-center gap-3 border-l-4 border-orange px-4 py-3">
      <TriangleAlert className="size-5 shrink-0 text-orange" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="text-headline text-label">「{last.name}」被中断：{reasonText(last.reason)}</p>
        <p className="text-footnote text-secondary-label">
          {gate.reason ?? '笔架和纸张还在中断时的位置，就可以直接续写。'}
        </p>
      </div>
      <Button
        variant="filled"
        icon={<Play />}
        disabled={!gate.canMove || gate.jobActive}
        loading={continueJob.isPending}
        onClick={() => continueJob.mutate({ id: last.id, from_line: from })}
      >
        继续写
      </Button>
      <IconButton
        label="忽略"
        onClick={() => {
          localStorage.setItem(DISMISS_KEY, last.id)
          setDismissed(last.id)
        }}
      >
        <X />
      </IconButton>
    </Card>
  )
}

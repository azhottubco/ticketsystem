'use client'

import { useState } from 'react'
import { Copy, RefreshCw, Webhook } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { eventLabels, webhookEvents, type WebhookEvent } from '@/lib/webhook-events'

type Hook = {
  url: string
  events: WebhookEvent[]
  deliveries: {
    id: string
    event: keyof typeof eventLabels
    createdAt: string
    attempts: number
    state: string
    result: string | null
  }[]
}

export function AgentWebhookDialog({ agentId, name, assignedOnly }: {
  agentId: string; name: string; assignedOnly: boolean
}) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [hook, setHook] = useState<Hook | null>(null)
  const [secret, setSecret] = useState('')
  const [url, setUrl] = useState('')
  const [events, setEvents] = useState<WebhookEvent[]>([])
  const [loaded, setLoaded] = useState(false)
  const dirty = url !== hook?.url || events.join() !== hook?.events.join()

  async function run(action: 'read' | 'save' | 'remove' | 'test') {
    if (action === 'remove' && !confirm('Remove the webhook, pending deliveries and delivery log?')) return
    if (action === 'save' && hook && hook.url !== url &&
      !confirm('Changing the URL clears pending deliveries and logs, and replaces the signing secret. Continue?')) return
    setBusy(true)
    try {
      const res = await fetch('/api/admin/agents/webhook', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, agentId, url, events }),
      })
      const data = await res.json()
      if (!res.ok) return toast.error(data.error || 'Could not update webhook.')
      const saved: Hook | null = data.hook
      setHook(saved)
      setLoaded(true)
      setUrl(saved?.url ?? '')
      setEvents(saved?.events ?? [assignedOnly ? 'ticket.assigned' : 'ticket.created', 'ticket.commented'])
      if (action === 'save' || !saved) setSecret(data.secret ?? '')
      if (action === 'test') toast.success('Test queued. Refresh the delivery log to check the result.')
      if (action === 'save') toast.success('Webhook saved')
      if (action === 'remove') toast.success('Webhook removed')
    } catch {
      toast.error('Could not reach the webhook settings. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={value => {
      if (busy) return
      setOpen(value)
      setSecret('')
      setLoaded(false)
      if (value) run('read')
    }}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm"><Webhook /> Webhook</Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Outbound webhook</DialogTitle>
          <DialogDescription className="break-words">
            {name} will receive signed notifications for {assignedOnly ? 'assigned' : 'all'} tickets.
            Its own actions are excluded.
          </DialogDescription>
        </DialogHeader>
        {!loaded ? <Button variant="outline" disabled={busy} onClick={() => run('read')}>
          {busy ? 'Loading…' : 'Retry'}
        </Button> : <>
          <label className="grid gap-2 text-sm font-medium">
            Receiver URL
            <Input type="url" autoComplete="off" placeholder="https://example.org/hooks/tickets"
              value={url} onChange={e => setUrl(e.target.value)} disabled={busy} />
          </label>
          <fieldset className="grid gap-3 text-sm sm:grid-cols-2" disabled={busy}>
            <legend className="mb-2 font-medium">Events</legend>
            {webhookEvents.map(event => (
              <label key={event} className="flex items-center gap-2">
                <input type="checkbox" checked={events.includes(event)}
                  onChange={e => setEvents(e.target.checked ? [...events, event] : events.filter(v => v !== event))} />
                {eventLabels[event]}
              </label>
            ))}
          </fieldset>
          {assignedOnly && <p className="text-xs text-muted-foreground">New tickets start unassigned. Select assignment changes to receive new work.</p>}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy || !url || !events.length} onClick={() => run('save')}>
              {hook && !dirty ? 'Show signing secret' : 'Save webhook'}
            </Button>
            {hook && <>
              <Button size="sm" variant="outline" disabled={busy || dirty} onClick={() => run('test')}>Send test</Button>
              <Button size="sm" variant="ghost" className="text-destructive" disabled={busy} onClick={() => run('remove')}>Remove</Button>
            </>}
          </div>
          {secret && !dirty && <div className="space-y-2 rounded-md border p-3">
            <p className="text-sm font-medium">Signing secret</p>
            <div className="flex gap-2">
              <Input aria-label="Signing secret" readOnly value={secret} onFocus={e => e.target.select()} />
              <Button size="icon" variant="outline" aria-label="Copy signing secret" onClick={async () => {
                try { await navigator.clipboard.writeText(secret); toast.success('Secret copied') }
                catch { toast.error('Select the secret and copy it manually.') }
              }}><Copy /></Button>
            </div>
            <p className="text-xs text-muted-foreground">Use this secret to verify the HMAC signature on your receiver. Keep your ticket API key separate.</p>
          </div>}
          {hook && <div>
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-medium">Recent deliveries</h3>
              <Button variant="ghost" size="sm" disabled={busy || dirty} onClick={() => run('read')}><RefreshCw /> Refresh</Button>
            </div>
            {!hook.deliveries.length && <p className="text-sm text-muted-foreground">No deliveries yet.</p>}
            <ul className="max-h-44 divide-y overflow-y-auto">
              {hook.deliveries.map(d => <li key={d.id} className="flex justify-between gap-2 py-2 text-xs">
                <div>{eventLabels[d.event]}<div className="text-muted-foreground">{new Date(d.createdAt).toLocaleString()}</div></div>
                <div className="text-right"><span className={d.state === 'failed' ? 'text-destructive' : 'capitalize'}>{d.state}</span>
                  <div className="text-muted-foreground">{d.result} · {d.attempts} {d.attempts === 1 ? 'attempt' : 'attempts'}</div>
                </div>
              </li>)}
            </ul>
          </div>}
        </>}
      </DialogContent>
    </Dialog>
  )
}

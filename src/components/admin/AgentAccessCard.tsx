'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { Copy, KeyRound, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { AgentWebhookDialog } from './AgentWebhookDialog'

type Agent = {
  userId: string
  user: { fullName: string | null }
  canWrite: boolean
  canCreate: boolean
  canUpload: boolean
  canDownload: boolean
  assignedOnly: boolean
  internalNotes: boolean
  revokedAt: Date | null
}

function Permissions({ agent }: { agent?: Agent }) {
  const [write, setWrite] = useState(agent?.canWrite ?? false)
  return (
    <fieldset className="space-y-3">
      <Label><input type="checkbox" name="write" checked={write} onChange={e => setWrite(e.target.checked)} /> Allow status changes and comments</Label>
      <div className={write ? 'pl-5 space-y-3' : 'pl-5 space-y-3 opacity-60'}>
        <Label><input type="checkbox" name="create" disabled={!write} defaultChecked={agent?.canCreate} /> Create tickets</Label>
        <Label><input type="checkbox" name="upload" disabled={!write} defaultChecked={agent?.canUpload} /> Upload and list attachments</Label>
      </div>
      <Label><input type="checkbox" name="download" defaultChecked={agent?.canDownload} /> Download and list attachments</Label>
      <p className="text-xs text-muted-foreground">Resolving or closing a ticket deletes its attachments.</p>
    </fieldset>
  )
}

function permissions(form: FormData) {
  return { canWrite: form.has('write'), canCreate: form.has('create'), canUpload: form.has('upload'), canDownload: form.has('download') }
}

export function AgentAccessCard({ agents }: { agents: Agent[] }) {
  const router = useRouter()
  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState<Agent | null>(null)
  const [pending, setPending] = useState<{ agent: Agent; revoke: boolean } | null>(null)
  const [secret, setSecret] = useState('')
  const [busy, setBusy] = useState(false)

  async function changeKey(method: 'POST' | 'PATCH' | 'DELETE' | 'PUT', data: object) {
    setBusy(true)
    try {
      const res = await fetch('/api/admin/agents', {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
      })
      if (!res.ok) {
        const error = await res.json()
        toast.error(error.error || 'Unable to update agent access.')
        return
      }
      if (method === 'DELETE') toast.success('Key revoked')
      else if (method === 'PUT') toast.success('Permissions updated')
      else setSecret((await res.json()).key)
      setEditing(null)
      setCreating(false)
      setPending(null)
      router.refresh()
    } catch {
      toast.error('Could not confirm the change. Refresh to check agent access.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader className="flex items-center justify-between gap-2">
        <CardTitle className="text-base">AI agent access</CardTitle>
        <Button size="sm" onClick={() => setCreating(true)}><Plus /> Add agent</Button>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm text-muted-foreground">
          Give each agent its own API key. Its name appears on comments and in ticket history.{' '}
          <a className="underline underline-offset-2" href="/agent-openapi.yaml" download>Download OpenAPI file</a>
        </p>
        <div className="divide-y">
          {agents.map(agent => (
            <div key={agent.userId} className="flex flex-wrap items-center justify-between gap-2 py-3">
              <div className="min-w-0">
                <p className="text-sm font-medium break-words">{agent.user.fullName}</p>
                <p className="text-xs text-muted-foreground">
                  {agent.revokedAt && <strong className="text-destructive">Revoked · </strong>}
                  {agent.assignedOnly ? 'Assigned tickets' : 'All tickets'} · {agent.canWrite ? 'Read and write' : 'Read only'}
                  {agent.internalNotes && ' · Internal notes'}
                  {agent.canCreate && ' · Create tickets'}
                  {agent.canUpload && ' · Upload'}
                  {agent.canDownload && ' · Download'}
                </p>
              </div>
              <div className="flex flex-wrap gap-1">
                {!agent.revokedAt && <Button variant="outline" size="sm" onClick={() => setEditing(agent)}>Permissions</Button>}
                {!agent.revokedAt && <AgentWebhookDialog agentId={agent.userId} name={agent.user.fullName ?? 'Agent'} assignedOnly={agent.assignedOnly} />}
                <Button variant="outline" size="sm" onClick={() => setPending({ agent, revoke: false })}>
                  {agent.revokedAt ? 'Restore access' : 'Replace key'}
                </Button>
                {!agent.revokedAt && (
                  <Button variant="ghost" size="sm" className="text-destructive"
                    onClick={() => setPending({ agent, revoke: true })}>Revoke</Button>
                )}
              </div>
            </div>
          ))}
        </div>
      </CardContent>

      <Dialog open={!!editing} onOpenChange={open => !busy && !open && setEditing(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Permissions for {editing?.user.fullName}</DialogTitle>
            <DialogDescription>Changes apply immediately to the existing key and its current ticket scope.</DialogDescription>
          </DialogHeader>
          {editing && <form className="space-y-5" onSubmit={e => {
            e.preventDefault()
            changeKey('PUT', { userId: editing.userId, ...permissions(new FormData(e.currentTarget)) })
          }}>
            <Permissions agent={editing} />
            <DialogFooter><Button disabled={busy}>Save permissions</Button></DialogFooter>
          </form>}
        </DialogContent>
      </Dialog>

      <Dialog open={creating} onOpenChange={open => !busy && setCreating(open)}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Add AI agent</DialogTitle>
            <DialogDescription>By default the agent can read assigned tickets and public comments. Assign tickets from the ticket details page.</DialogDescription>
          </DialogHeader>
          <form className="space-y-5" onSubmit={event => {
            event.preventDefault()
            const form = new FormData(event.currentTarget)
            changeKey('POST', {
              name: form.get('name'), ...permissions(form),
              assignedOnly: !form.has('all'), internalNotes: form.has('notes'),
            })
          }}>
            <div className="space-y-2">
              <Label htmlFor="agent-name">Agent name</Label>
              <Input id="agent-name" name="name" placeholder="Support assistant" maxLength={60} required />
            </div>
            <div className="space-y-3">
              <Label><input type="checkbox" name="all" /> Access all tickets, including unassigned tickets</Label>
              <Label><input type="checkbox" name="notes" /> Include internal notes</Label>
              <Permissions />
              <p className="text-xs text-muted-foreground">
                Public comments and status changes notify the requester.
              </p>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={() => setCreating(false)}>Cancel</Button>
              <Button disabled={busy}><KeyRound /> Create key</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={!!secret} onOpenChange={open => !open && setSecret('')}>
        <DialogContent className="min-w-0" onInteractOutside={e => e.preventDefault()}>
          <DialogHeader>
            <DialogTitle>Save your API key</DialogTitle>
            <DialogDescription>This key is shown once. Store it in your agent’s secret manager.</DialogDescription>
          </DialogHeader>
          <div className="flex min-w-0 gap-2">
            <Input aria-label="API key" className="font-mono" readOnly value={secret} onFocus={e => e.target.select()} />
            <Button variant="outline" onClick={async () => {
              try {
                await navigator.clipboard.writeText(secret)
                toast.success('Key copied')
              } catch {
                toast.error('Select and copy the key manually.')
              }
            }}><Copy /> Copy</Button>
          </div>
          <p className="text-sm break-all">Send <code>Authorization: Bearer &lt;key&gt;</code> with requests to <code>{secret && window.location.origin}/api/tickets</code>.</p>
          <DialogFooter><Button onClick={() => setSecret('')}>Done</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={!!pending}
        onOpenChange={open => !open && !busy && setPending(null)}
        title={pending?.revoke ? 'Revoke access?' : 'Issue a new key?'}
        description={pending?.revoke
          ? `${pending.agent.user.fullName} will lose access. Its webhook and delivery log will be removed. Assignments, comments and history will remain.`
          : `This grants ${pending?.agent.user.fullName} access with the same permissions and invalidates any previous key.`}
        confirmLabel={pending?.revoke ? 'Revoke' : 'Issue key'}
        variant={pending?.revoke ? 'destructive' : 'default'}
        loading={busy}
        onConfirm={() => pending && changeKey(pending.revoke ? 'DELETE' : 'PATCH', { userId: pending.agent.userId })}
      />
    </Card>
  )
}

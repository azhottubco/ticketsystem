import { createHash } from 'node:crypto'
import { NextResponse } from 'next/server'
import { auth } from '@/auth'
import { prisma } from '@/lib/prisma'

export function hashAgentKey(key: string) {
  return createHash('sha256').update(key).digest('hex')
}

// Only call this on endpoints explicitly available to AI agents.
export async function ticketAccess(request: Request, permission?: 'canCreate' | 'canUpload' | 'canDownload' | 'listFiles') {
  const authorization = request.headers.get('authorization')
  const unauthorized = () => NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  // Never fall back to a browser session when a client supplies a credential.
  if (authorization !== null) {
    const key = /^Bearer (tsk_[A-Za-z0-9_-]{43})$/i.exec(authorization)?.[1]
    if (!key) return unauthorized()
    const agent = await prisma.aiAgent.findUnique({
      where: { keyHash: hashAgentKey(key), revokedAt: null, user: { role: 'agent' } },
      select: {
        userId: true, assignedOnly: true, canWrite: true, internalNotes: true,
        canCreate: true, canUpload: true, canDownload: true,
      },
    })
    if (!agent) return unauthorized()
    const allowed = permission === 'listFiles' ? agent.canUpload || agent.canDownload : !permission || agent[permission]
    if (!allowed || (!['GET', 'HEAD'].includes(request.method) && !agent.canWrite)) {
      return NextResponse.json({ error: 'Key lacks permission for this operation' }, { status: 403 })
    }
    return {
      userId: agent.userId, role: 'agent', agent,
      scope: agent.assignedOnly ? { assignedToId: agent.userId } : {},
      internalNotes: agent.internalNotes,
    }
  }

  const session = await auth()
  if (!session?.user?.id) return unauthorized()
  const role = (session.user as { role?: string }).role ?? 'user'
  const userId = session.user.id
  const staff = role === 'admin' || role === 'agent'
  return {
    userId, role, agent: null,
    scope: staff ? {} : { createdById: userId },
    internalNotes: staff,
  }
}

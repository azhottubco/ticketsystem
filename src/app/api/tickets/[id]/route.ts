import { NextRequest, NextResponse } from 'next/server'
import { auth } from '@/auth'
import { prisma } from '@/lib/prisma'
import { withWebhooks } from '@/lib/webhooks'
import type { WebhookEvent } from '@/lib/webhook-events'
import { ticketAccess } from '@/lib/ticket-access'
import { Prisma, TicketStatus } from '@prisma/client'
import { sendStatusChangeEmail, sendPriorityChangeEmail, sendAssignmentEmail } from '@/lib/email'
import { del } from '@vercel/blob'
import { z } from 'zod'

const updateSchema = z.object({
  title: z.string().min(3).max(200).optional(),
  description: z.string().min(10).optional(),
  status: z.enum(TicketStatus).optional(),
  priority: z.enum(['low', 'medium', 'high', 'critical']).optional(),
  assignedToId: z.string().nullable().optional(),
  categoryId: z.string().nullable().optional(),
})
const agentUpdate = z.strictObject({ status: z.enum(TicketStatus) })

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const access = await ticketAccess(request)
  if (access instanceof NextResponse) return access

  const ticket = await prisma.ticket.findUnique({
    where: { id, ...access.scope },
    include: {
      category: true,
      creator: { select: { id: true, fullName: true, email: !access.agent, role: true } },
      assignee: { select: { id: true, fullName: true, email: !access.agent, role: true } },
      history: {
        include: { changer: { select: { id: true, fullName: true, email: !access.agent } } },
        orderBy: { createdAt: 'desc' },
      },
    },
  })

  if (!ticket) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  return NextResponse.json(ticket)
}

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const access = await ticketAccess(request)
  if (access instanceof NextResponse) return access
  const { userId, role, agent, scope } = access
  const body = await request.json().catch(() => null)
  const parsed = (agent ? agentUpdate : updateSchema).safeParse(body)
  if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 })

  const updates: z.infer<typeof updateSchema> = parsed.data

  if (updates.priority && role !== 'admin') {
    return NextResponse.json({ error: 'Only admins can change priority' }, { status: 403 })
  }
  if (updates.assignedToId !== undefined && role !== 'admin') {
    return NextResponse.json({ error: 'Only admins can assign tickets' }, { status: 403 })
  }
  if (updates.status && role === 'user') {
    return NextResponse.json({ error: 'Users cannot change status' }, { status: 403 })
  }

  const current = await prisma.ticket.findUnique({ where: { id, ...scope } })
  if (!current) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  if (updates.assignedToId) {
    const assignee = await prisma.user.findUnique({
      where: { id: updates.assignedToId, role: { in: ['agent', 'admin'] } },
      select: { aiAgent: { select: { revokedAt: true } } },
    })
    if (!assignee || assignee.aiAgent?.revokedAt) {
      return NextResponse.json({ error: 'Invalid assignee' }, { status: 400 })
    }
  }

  // Auto-set resolved/closed timestamps
  const extra: { resolvedAt?: Date; closedAt?: Date } = {}
  if (updates.status === 'resolved' && current.status !== 'resolved') extra.resolvedAt = new Date()
  if (updates.status === 'closed' && current.status !== 'closed') extra.closedAt = new Date()

  // Save history in the same transaction as the ticket change.
  const historyEntries: Prisma.TicketHistoryUncheckedCreateWithoutTicketInput[] = []
  for (const [field, newValue] of Object.entries(updates)) {
    const oldValue = current[field as keyof typeof current]
    if (oldValue !== newValue) {
      historyEntries.push({
        changedById: userId,
        field,
        oldValue: oldValue != null ? String(oldValue) : null,
        newValue: newValue != null ? String(newValue) : null,
      })
    }
  }
  const events: WebhookEvent[] = []
  if (updates.status && updates.status !== current.status) events.push('ticket.status_changed')
  if (updates.priority && updates.priority !== current.priority) events.push('ticket.priority_changed')
  if (updates.assignedToId !== undefined && updates.assignedToId !== current.assignedToId) events.push('ticket.assigned')
  const ticket = await withWebhooks(tx => tx.ticket.update({
    where: { id, ...scope, updatedAt: current.updatedAt },
    data: { ...updates, ...extra, history: { create: historyEntries } },
    include: {
      category: true,
      creator: { select: { id: true, fullName: true, email: true } },
      assignee: { select: { id: true, fullName: true, email: true, aiAgent: { select: { userId: true } } } },
    },
  }), userId, events).catch(error => {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') return null
    throw error
  })
  if (!ticket) return NextResponse.json({ error: 'Ticket changed. Reload and retry.' }, { status: 409 })

  // Notify creator on status change
  if (updates.status && updates.status !== current.status && !ticket.creator.email.endsWith('@agents.invalid')) {
    await sendStatusChangeEmail(ticket.creator.email, { id: ticket.id, title: ticket.title, status: ticket.status })
      .catch(() => console.error('Status notification failed for ticket', id))
  }

  // Notify creator on priority change
  if (updates.priority && updates.priority !== current.priority && !ticket.creator.email.endsWith('@agents.invalid')) {
    await sendPriorityChangeEmail(ticket.creator.email, { id: ticket.id, title: ticket.title, priority: ticket.priority })
      .catch(() => console.error('Priority notification failed for ticket', id))
  }

  // Notify newly assigned agent/admin
  if (updates.assignedToId && updates.assignedToId !== current.assignedToId && ticket.assignee && !ticket.assignee.aiAgent) {
    await sendAssignmentEmail(ticket.assignee.email, {
      id: ticket.id,
      title: ticket.title,
      priority: ticket.priority,
      creatorName: ticket.creator.fullName,
      creatorEmail: ticket.creator.email,
    })
  }

  // Clean up attachments when ticket is resolved or closed
  const isBeingFinalized = (updates.status === 'resolved' || updates.status === 'closed')
    && current.status !== updates.status
  if (isBeingFinalized) {
    const attachments = await prisma.ticketAttachment.findMany({
      where: { ticketId: id },
      select: { id: true, url: true },
    })
    if (attachments.length > 0) {
      await Promise.all(attachments.map(a => a.url && del(a.url)))
      await prisma.ticketAttachment.deleteMany({ where: { id: { in: attachments.map(a => a.id) } } })
    }
  }

  if (agent) {
    const { status, updatedAt, resolvedAt, closedAt } = ticket
    return NextResponse.json({ id, status, updatedAt, resolvedAt, closedAt })
  }
  return NextResponse.json(ticket)
}

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const session = await auth()
  if (!session?.user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const role = (session.user as { role?: string }).role
  if (role !== 'admin') return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  await prisma.ticket.delete({ where: { id } })
  return new NextResponse(null, { status: 204 })
}

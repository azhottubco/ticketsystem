import type { Prisma } from '@prisma/client'
import { after } from 'next/server'
import { setTimeout as delay } from 'node:timers/promises'
import { prisma } from '@/lib/prisma'
import { postWebhook } from '@/lib/webhook-http'
import type { WebhookEvent } from '@/lib/webhook-events'

const retries = [2000, 8000]

// The write and its notifications commit together. HTTP runs outside the transaction.
export async function withWebhooks<T extends { id: string; ticketId?: string }>(
  write: (tx: Prisma.TransactionClient) => Promise<T>,
  actor: string,
  events: WebhookEvent[],
  internal = false,
) {
  const result = await prisma.$transaction(async tx => {
    const row = await write(tx)
    if (!events.length) return row
    const ticketId = row.ticketId ?? row.id
    const ticket = await tx.ticket.findUniqueOrThrow({ where: { id: ticketId }, select: { assignedToId: true } })
    const hooks = await tx.agentWebhook.findMany({
      where: {
        agentId: { not: actor }, events: { hasSome: events },
        agent: {
          revokedAt: null, keyHash: { not: null }, user: { role: 'agent' },
          ...(internal && { internalNotes: true }),
          OR: [{ assignedOnly: false }, { userId: ticket.assignedToId ?? '' }],
        },
      },
      select: { id: true, events: true },
    })
    const data = hooks.flatMap(hook => events.filter(event => hook.events.includes(event))
      .map(event => ({ event, webhookId: hook.id, ticketId, internal })))
    if (data.length) await tx.webhookDelivery.createMany({ data })
    return row
  })
  after(drainWebhooks)
  return result
}

export async function testWebhook(webhookId: string) {
  await prisma.webhookDelivery.create({ data: { webhookId, event: 'webhook.test' } })
  after(drainWebhooks)
}

async function deliver(id: string) {
  for (;;) {
    // A conditional lease prevents two concurrent requests from sending the same attempt.
    const claim = await prisma.webhookDelivery.updateMany({
      where: { id, state: 'pending', nextAt: { lte: new Date() } },
      data: { nextAt: new Date(Date.now() + 60000) },
    })
    if (!claim.count) return
    const job = await prisma.webhookDelivery.findUnique({
      where: { id },
      include: { webhook: { include: { agent: { select: {
        assignedOnly: true, internalNotes: true, revokedAt: true, user: { select: { role: true } },
      } } } } },
    })
    if (!job) return
    const { webhook, event, ticketId, createdAt } = job
    const { agent } = webhook
    const allowed = !agent.revokedAt && agent.user.role === 'agent' &&
      (!job.internal || agent.internalNotes) &&
      (ticketId ? webhook.events.includes(event) && await prisma.ticket.findUnique({
        where: { id: ticketId, ...(agent.assignedOnly && { assignedToId: webhook.agentId }) },
        select: { id: true },
      }) : event === 'webhook.test')
    if (!allowed) {
      await prisma.webhookDelivery.updateMany({ where: { id }, data: { state: 'skipped' } })
      return
    }

    const body = JSON.stringify({ id, event, ticketId, createdAt, internal: job.internal })
    const code = await postWebhook(webhook, body).catch(() => 0)
    const ok = code >= 200 && code < 300
    const wait = retries[job.attempts]
    const state = ok ? 'delivered' : wait ? 'pending' : 'failed'
    await prisma.webhookDelivery.updateMany({
      where: { id, state: 'pending', attempts: job.attempts },
      data: {
        state, attempts: { increment: 1 }, result: code ? 'HTTP ' + code : 'Connection failed',
        nextAt: new Date(Date.now() + (wait ?? 0)),
      },
    })
    if (state !== 'pending') return
    await delay(wait + 25)
  }
}

export async function drainWebhooks() {
  const deadline = Date.now() + 25000
  do {
    const jobs = await prisma.webhookDelivery.findMany({
      where: { state: 'pending', nextAt: { lte: new Date() } },
      select: { id: true }, orderBy: { nextAt: 'asc' }, take: 10,
    })
    if (!jobs.length) break
    await Promise.all(jobs.map(job => deliver(job.id)))
  } while (Date.now() < deadline)
}

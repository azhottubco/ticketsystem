import { NextRequest, NextResponse } from 'next/server'
import { createHash } from 'node:crypto'
import { prisma } from '@/lib/prisma'
import { withWebhooks } from '@/lib/webhooks'
import { ticketAccess } from '@/lib/ticket-access'
import { TicketPriority, TicketStatus, Prisma } from '@prisma/client'
import { sendNewTicketEmail } from '@/lib/email'
import { z } from 'zod'

const createSchema = z.object({
  title: z.string().min(3).max(200),
  description: z.string().min(10),
  priority: z.enum(['low', 'medium', 'high', 'critical']).default('medium'),
  categoryId: z.string().nullable().optional(),
})

const filters = z.object({
  status: z.enum(TicketStatus).optional(),
  priority: z.enum(TicketPriority).optional(),
  search: z.string().optional(),
  page: z.coerce.number().int().positive().max(1_000_000).default(1),
  limit: z.coerce.number().int().positive().max(100).default(25),
})

export async function GET(request: NextRequest) {
  const access = await ticketAccess(request)
  if (access instanceof NextResponse) return access
  const parsed = filters.safeParse(Object.fromEntries(request.nextUrl.searchParams))
  if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 })
  const { status, priority, search, page, limit } = parsed.data
  const skip = (page - 1) * limit

  const where: Prisma.TicketWhereInput = { ...access.scope }
  if (status) where.status = status
  if (priority) where.priority = priority
  if (search) {
    where.OR = [
      { title: { contains: search, mode: 'insensitive' } },
      { description: { contains: search, mode: 'insensitive' } },
    ]
  }

  const [data, count] = await Promise.all([
    prisma.ticket.findMany({
      where,
      include: {
        category: true,
        creator: { select: { id: true, fullName: true, email: !access.agent } },
        assignee: { select: { id: true, fullName: true, email: !access.agent } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip,
      take: limit,
    }),
    prisma.ticket.count({ where }),
  ])

  return NextResponse.json({ data, count, page, limit })
}

export async function POST(request: NextRequest) {
  const access = await ticketAccess(request, 'canCreate')
  if (access instanceof NextResponse) return access
  const { userId: creatorId, agent, scope } = access

  const body = await request.json().catch(() => null)
  const parsed = (agent ? createSchema.strict() : createSchema).safeParse(body)
  if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 })
  const messageId = agent && request.headers.get('idempotency-key')?.trim()
  const key = messageId ? createHash('sha256').update(JSON.stringify([creatorId, messageId])).digest('hex') : null
  const ticket = await withWebhooks(tx => tx.ticket.create({
    data: {
      title: parsed.data.title,
      description: parsed.data.description,
      priority: parsed.data.priority,
      categoryId: parsed.data.categoryId ?? null,
      createdById: creatorId,
      assignedToId: agent?.assignedOnly ? creatorId : null,
      ...(key && { emailImport: { create: { key } } }),
    },
    include: {
      category: true,
      creator: { select: { id: true, fullName: true, email: true } },
    },
  }), creatorId, agent?.assignedOnly ? ['ticket.created', 'ticket.assigned'] : ['ticket.created'])
    .catch(async error => {
      if (key && error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const existing = await prisma.ticket.findFirst({ where: { emailImport: { key }, ...scope } })
        return existing ? NextResponse.json(existing) :
          NextResponse.json({ error: 'Previously imported ticket is inaccessible' }, { status: 409 })
      }
      throw error
    })
  if (ticket instanceof NextResponse) return ticket

  // Notify all admins
  const admins = await prisma.user.findMany({
    where: { role: 'admin' },
    select: { email: true },
  })
  await sendNewTicketEmail(
    admins.map(a => a.email),
    {
      id: ticket.id,
      title: ticket.title,
      priority: ticket.priority,
      creatorName: ticket.creator.fullName,
      creatorEmail: ticket.creator.email,
    }
  ).catch(() => console.error('New ticket notification failed for ticket', ticket.id))

  if (agent) {
    const { creator, ...data } = ticket
    return NextResponse.json({ ...data, creator: { id: creator.id, fullName: creator.fullName } }, { status: 201 })
  }
  return NextResponse.json(ticket, { status: 201 })
}

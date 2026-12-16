import { NextRequest, NextResponse } from 'next/server'
import { auth } from '@/auth'
import { prisma } from '@/lib/prisma'
import { withWebhooks } from '@/lib/webhooks'
import { ticketAccess } from '@/lib/ticket-access'
import { TicketPriority, TicketStatus, type Prisma } from '@prisma/client'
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
  const session = await auth()
  if (!session?.user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = await request.json()
  const parsed = createSchema.safeParse(body)
  if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 })

  const creatorId = session.user.id!
  const ticket = await withWebhooks(tx => tx.ticket.create({
    data: {
      title: parsed.data.title,
      description: parsed.data.description,
      priority: parsed.data.priority,
      categoryId: parsed.data.categoryId ?? null,
      createdById: creatorId,
    },
    include: {
      category: true,
      creator: { select: { id: true, fullName: true, email: true } },
    },
  }), creatorId, ['ticket.created'])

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

  return NextResponse.json(ticket, { status: 201 })
}

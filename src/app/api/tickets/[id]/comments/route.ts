import { NextRequest, NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { withWebhooks } from '@/lib/webhooks'
import { ticketAccess } from '@/lib/ticket-access'
import { ticketRecipients } from '@/lib/ticket-recipients'
import { sendNewCommentEmail } from '@/lib/email'
import { z } from 'zod'

const schema = z.strictObject({
  body: z.string().trim().min(1).max(5000),
  isInternal: z.boolean().default(false),
})

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const access = await ticketAccess(request)
  if (access instanceof NextResponse) return access

  const ticket = await prisma.ticket.findUnique({
    where: { id, ...access.scope },
    select: {
      comments: {
        where: access.internalNotes ? {} : { isInternal: false },
        include: {
          author: { select: { id: true, fullName: true, email: !access.agent, role: true } },
        },
        orderBy: { createdAt: 'asc' },
      },
    },
  })
  if (!ticket) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  return NextResponse.json(ticket.comments)
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const access = await ticketAccess(request)
  if (access instanceof NextResponse) return access
  const { userId, role, scope, agent } = access

  const parsed = schema.safeParse(await request.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 })
  const { body, isInternal } = parsed.data
  if (isInternal && !access.internalNotes) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const result = await withWebhooks(tx => tx.comment.create({
    data: {
      body, isInternal,
      ticket: { connect: { id, ...scope } },
      author: { connect: { id: userId } },
    },
    include: {
      author: { select: { id: true, fullName: true, email: !agent, role: true } },
      ticket: { select: {
        id: true, title: true,
        creator: { select: { id: true, email: true } },
        assignee: { select: { id: true, email: true, aiAgent: { select: { userId: true } } } },
      } },
    },
  }), userId, ['ticket.commented'], isInternal).catch(error => {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') return null
    throw error
  })
  if (!result) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const { ticket, ...comment } = result
  if (!isInternal) {
    const recipients = await ticketRecipients(ticket, userId, role === 'admin' || role === 'agent')
    await sendNewCommentEmail(recipients, ticket, comment.author.fullName || comment.author.email || 'Support')
      .catch(() => console.error('Comment notification failed for ticket', id))
  }
  return NextResponse.json(comment, { status: 201 })
}

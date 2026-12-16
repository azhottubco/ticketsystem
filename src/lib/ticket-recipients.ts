import { prisma } from '@/lib/prisma'

type Contact = { id: string; email: string }
type Participants = { creator: Contact; assignee: (Contact & { aiAgent: { userId: string } | null }) | null }

// AI identities have no mailbox. Route customer updates to human staff instead.
export async function ticketRecipients(ticket: Participants, userId: string, isStaff: boolean) {
  if (isStaff) return ticket.creator.id !== userId && !ticket.creator.email.endsWith('@agents.invalid') ? [ticket.creator.email] : []
  if (ticket.assignee && !ticket.assignee.aiAgent && ticket.assignee.id !== userId) {
    return [ticket.assignee.email]
  }
  const staff = await prisma.user.findMany({
    where: { role: { in: ['admin', 'agent'] }, aiAgent: null },
    select: { email: true },
  })
  return staff.map(s => s.email)
}

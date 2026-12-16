import { createHash } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { withWebhooks } from '@/lib/webhooks'
import { ticketAccess } from '@/lib/ticket-access'
import { ticketRecipients } from '@/lib/ticket-recipients'
import { allowedTypes, maxBytes, partBytes } from '@/lib/attachments'
import { sendAttachmentEmail } from '@/lib/email'

const metadata = {
  id: true, filename: true, size: true, mimeType: true, createdAt: true,
  ticketId: true, uploadedById: true,
  uploadedBy: { select: { id: true, fullName: true } },
} as const

function link<T extends { id: string; ticketId: string }>(file: T) {
  return { ...file, url: `/api/tickets/${file.ticketId}/attachments/${file.id}` }
}

function error(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status })
}

const chunk = z.object({
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  parts: z.coerce.number().int().min(2).max(Math.ceil(maxBytes / partBytes)),
  part: z.string().regex(/^[0-3]$/).transform(Number),
})

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const access = await ticketAccess(request, 'listFiles')
  if (access instanceof NextResponse) return access
  const ticket = await prisma.ticket.findUnique({
    where: { id, ...access.scope },
    select: { attachments: { select: metadata, orderBy: { createdAt: 'asc' } } },
  })
  if (!ticket) return error('Not found', 404)
  return NextResponse.json(ticket.attachments.map(link), { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const access = await ticketAccess(request, 'canUpload')
  if (access instanceof NextResponse) return access
  const { userId, scope, role } = access
  const ticket = await prisma.ticket.findUnique({
    where: { id, ...scope },
    select: {
      title: true,
      creator: { select: { id: true, email: true } },
      assignee: { select: { id: true, email: true, aiAgent: { select: { userId: true } } } },
    },
  })
  if (!ticket) return error('Not found', 404)
  if (Number(request.headers.get('content-length')) > maxBytes + 65536) return error('File too large', 413)
  const form = await request.formData().catch(() => null)
  const file = form?.get('file')
  if (!form || !(file instanceof File) || form.getAll('file').length !== 1 || !file.size) {
    return error('Expected a single non-empty multipart file')
  }
  if (file.size > maxBytes) return error('File exceeds 10 MB limit', 413)
  if (!allowedTypes.includes(file.type)) return error('File type not allowed', 415)
  const filename = file.name.trim()
  if (!filename || filename.length > 255 || /[<>/\\\p{Cc}]/u.test(filename)) return error('Invalid filename')

  let bytes = Buffer.from(await file.arrayBuffer())
  const parsed = ['digest', 'part', 'parts'].some(k => form.has(k))
    ? chunk.safeParse(Object.fromEntries(form)) : null
  if (parsed && !parsed.success) return error('Invalid upload part metadata')
  const partInfo = parsed?.data
  if (partInfo) {
    const { digest, part, parts } = partInfo
    const last = part === parts - 1
    if (part >= parts || (!last && bytes.length !== partBytes) || bytes.length > partBytes ||
        part * partBytes + bytes.length > maxBytes) return error('Invalid part size or index')
    const scopeKey = { userId, ticketId: id, digest }
    if (!last) {
      const key = { ...scopeKey, part }
      await prisma.uploadPart.upsert({
        where: { ticketId_userId_digest_part: key },
        create: { ...key, data: bytes }, update: { data: bytes, createdAt: new Date() }, select: { part: true },
      })
      return NextResponse.json({ part }, { status: 202 })
    }
    const earlier = await prisma.uploadPart.findMany({
      where: { ...scopeKey, part: { lt: part } }, orderBy: { part: 'asc' }, select: { data: true },
    })
    if (earlier.length !== part) return error('Missing earlier parts. Retry from part zero.', 409)
    bytes = Buffer.concat([...earlier.map(p => p.data), bytes])
  }
  const digest = createHash('sha256').update(bytes).digest('hex')
  if (partInfo && digest !== partInfo.digest) return error('File checksum mismatch')

  // The unique constraint also handles two agents importing the same bytes concurrently.
  const attachment = await withWebhooks(tx => tx.ticketAttachment.create({
    data: {
      ticket: { connect: { id, ...scope } },
      uploadedBy: { connect: { id: userId } },
      filename, size: bytes.length, mimeType: file.type,
      content: { create: { ticketId: id, digest, data: bytes } },
    },
    select: metadata,
  }), userId, ['ticket.attachment_added']).catch(async cause => {
    if (cause instanceof Prisma.PrismaClientKnownRequestError) {
      if (cause.code === 'P2025') return error('Not found', 404)
      if (cause.code === 'P2002') {
        const existing = await prisma.ticketAttachment.findFirst({
          where: { ticketId: id, ticket: scope, content: { digest } }, select: metadata,
        })
        if (existing) return NextResponse.json({ ...link(existing), duplicate: true })
        return error('Retry upload', 409)
      }
    }
    throw cause
  })
  if (partInfo) await prisma.uploadPart.deleteMany({ where: { ticketId: id, userId, digest } })
  if (attachment instanceof NextResponse) return attachment

  if (request.nextUrl.searchParams.get('skipNotify') !== '1') {
    const recipients = await ticketRecipients(ticket, userId, role === 'admin' || role === 'agent')
    if (recipients.length) {
      await sendAttachmentEmail(recipients, { id, title: ticket.title },
        attachment.uploadedBy.fullName || 'Support', filename)
        .catch(() => console.error('Attachment notification failed for ticket', id))
    }
  }
  return NextResponse.json(link(attachment), { status: 201 })
}

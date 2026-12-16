import { NextRequest, NextResponse } from 'next/server'
import { auth } from '@/auth'
import { prisma } from '@/lib/prisma'
import { del } from '@vercel/blob'
import { ticketAccess } from '@/lib/ticket-access'

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; attachmentId: string }> }
) {
  const access = await ticketAccess(request, 'canDownload')
  if (access instanceof NextResponse) return access
  const { id, attachmentId } = await params
  const file = await prisma.ticketAttachment.findUnique({
    where: { id: attachmentId, ticketId: id, ticket: access.scope },
    select: { url: true, mimeType: true, filename: true, content: { select: { data: true } } },
  })
  const missing = () => NextResponse.json({ error: 'Not found' }, { status: 404 })
  if (!file) return missing()
  let stream: ReadableStream | null = null
  if (file.content) {
    stream = new Blob([file.content.data]).stream()
  } else if (file.url) {
    // Proxy existing public files. Never forward the user's Authorization header.
    const url = new URL(file.url)
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.public.blob.vercel-storage.com')) return missing()
    const response = await fetch(url, { redirect: 'error', cache: 'no-store' })
    if (response.ok) stream = response.body
  }
  if (!stream) return missing()
  const name = encodeURIComponent(file.filename).replace(/'/g, '%27')
  return new Response(stream, { headers: {
    'Content-Type': file.mimeType,
    'Content-Disposition': "attachment; filename*=UTF-8''" + name,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  } })
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; attachmentId: string }> }
) {
  const { id, attachmentId } = await params
  const session = await auth()
  if (!session?.user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const role = (session.user as { role?: string }).role
  const userId = session.user.id!

  const attachment = await prisma.ticketAttachment.findUnique({
    where: { id: attachmentId },
    select: { ticketId: true, uploadedById: true, url: true },
  })

  if (!attachment || attachment.ticketId !== id) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }

  // Only the uploader or an admin can delete
  if (role !== 'admin' && attachment.uploadedById !== userId) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  if (attachment.url) await del(attachment.url)
  await prisma.ticketAttachment.delete({ where: { id: attachmentId } })

  return new NextResponse(null, { status: 204 })
}

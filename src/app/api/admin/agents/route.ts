import { randomBytes, randomUUID } from 'node:crypto'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { checkAdmin } from '@/lib/check-admin'
import { prisma } from '@/lib/prisma'
import { hashAgentKey } from '@/lib/ticket-access'

const fileAccess = z.strictObject({
  canCreate: z.boolean(), canUpload: z.boolean(), canDownload: z.boolean(),
})

const createSchema = z.strictObject({
  ...fileAccess.partial().shape,
  name: z.string().trim().min(1).max(60).regex(/^[^<>\p{Cc}]+$/u),
  canWrite: z.boolean().default(false),
  assignedOnly: z.boolean().default(true),
  internalNotes: z.boolean().default(false),
})
const idSchema = z.strictObject({ userId: z.string().min(1) })

function issueKey() {
  const key = 'tsk_' + randomBytes(32).toString('base64url')
  return { key, keyHash: hashAgentKey(key) }
}

const headers = { 'Cache-Control': 'no-store' }

export async function PUT(request: Request) {
  const denied = await checkAdmin(request)
  if (denied) return denied
  const input = idSchema.extend({ ...fileAccess.shape, canWrite: z.boolean() }).safeParse(await request.json().catch(() => null))
  if (!input.success) return NextResponse.json({ error: 'Invalid permissions' }, { status: 400 })
  const { userId, ...data } = input.data
  if (!data.canWrite && (data.canCreate || data.canUpload)) {
    return NextResponse.json({ error: 'Enable write access to create tickets or upload files.' }, { status: 400 })
  }
  const result = await prisma.aiAgent.updateMany({ where: { userId, revokedAt: null }, data })
  if (!result.count) return NextResponse.json({ error: 'Active agent required' }, { status: 404 })
  return new NextResponse(null, { status: 204 })
}

export async function POST(request: Request) {
  const denied = await checkAdmin(request)
  if (denied) return denied
  const input = createSchema.safeParse(await request.json().catch(() => null))
  if (!input.success) return NextResponse.json({ error: 'Enter a valid agent name and permissions.' }, { status: 400 })

  const { name, ...permissions } = input.data
  if (!permissions.canWrite && (permissions.canCreate || permissions.canUpload)) {
    return NextResponse.json({ error: 'Enable write access to create tickets or upload files.' }, { status: 400 })
  }
  const { key, keyHash } = issueKey()
  const { userId } = await prisma.aiAgent.create({
    data: {
      ...permissions, keyHash,
      user: { create: {
        fullName: name + ' (AI)', role: 'agent',
        email: randomUUID() + '@agents.invalid', password: '',
      } },
    },
    select: { userId: true },
  })
  return NextResponse.json({ userId, key }, { status: 201, headers })
}

// Replacing a lost key retains the same identity, assignments and permissions.
export async function PATCH(request: Request) {
  const denied = await checkAdmin(request)
  if (denied) return denied
  const input = idSchema.safeParse(await request.json().catch(() => null))
  if (!input.success) return NextResponse.json({ error: 'Invalid agent' }, { status: 400 })
  const { key, keyHash } = issueKey()
  const result = await prisma.aiAgent.updateMany({
    where: input.data, data: { keyHash, revokedAt: null },
  })
  if (!result.count) return NextResponse.json({ error: 'Agent not found' }, { status: 404 })
  return NextResponse.json({ key }, { headers })
}

export async function DELETE(request: Request) {
  const denied = await checkAdmin(request)
  if (denied) return denied
  const input = idSchema.safeParse(await request.json().catch(() => null))
  if (!input.success) return NextResponse.json({ error: 'Invalid agent' }, { status: 400 })
  await prisma.$transaction([
    prisma.aiAgent.updateMany({
      where: { ...input.data, revokedAt: null }, data: { keyHash: null, revokedAt: new Date() },
    }),
    prisma.agentWebhook.deleteMany({ where: { agentId: input.data.userId } }),
  ])
  return new NextResponse(null, { status: 204 })
}

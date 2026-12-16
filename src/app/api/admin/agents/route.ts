import { randomBytes, randomUUID } from 'node:crypto'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { auth } from '@/auth'
import { prisma } from '@/lib/prisma'
import { hashAgentKey } from '@/lib/ticket-access'

const createSchema = z.strictObject({
  name: z.string().trim().min(1).max(60).regex(/^[^<>\p{Cc}]+$/u),
  canWrite: z.boolean().default(false),
  assignedOnly: z.boolean().default(true),
  internalNotes: z.boolean().default(false),
})
const idSchema = z.strictObject({ userId: z.string().min(1) })

async function checkAdmin(request: Request) {
  const session = await auth()
  if (!session?.user?.id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const admin = await prisma.user.findUnique({
    where: { id: session.user.id, role: 'admin', mustChangePassword: false },
    select: { id: true },
  })
  if (!admin) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
    return NextResponse.json({ error: 'Expected JSON' }, { status: 415 })
  }
}

function issueKey() {
  const key = 'tsk_' + randomBytes(32).toString('base64url')
  return { key, keyHash: hashAgentKey(key) }
}

const headers = { 'Cache-Control': 'no-store' }

export async function POST(request: Request) {
  const denied = await checkAdmin(request)
  if (denied) return denied
  const input = createSchema.safeParse(await request.json().catch(() => null))
  if (!input.success) return NextResponse.json({ error: 'Enter a valid agent name and permissions.' }, { status: 400 })

  const { name, ...permissions } = input.data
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
  await prisma.aiAgent.updateMany({
    where: { ...input.data, revokedAt: null }, data: { keyHash: null, revokedAt: new Date() },
  })
  return new NextResponse(null, { status: 204 })
}

import { NextResponse } from 'next/server'
import { auth } from '@/auth'
import { prisma } from '@/lib/prisma'

export async function checkAdmin(request: Request) {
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

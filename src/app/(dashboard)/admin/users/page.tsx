import { prisma } from '@/lib/prisma'
import { User } from '@/types'
import { UsersPageClient } from '@/components/admin/UsersPageClient'

export default async function UsersPage() {
  const raw = await prisma.user.findMany({
    where: { aiAgent: null },
    select: { id: true, email: true, fullName: true, role: true, createdAt: true, updatedAt: true },
    orderBy: { fullName: 'asc' },
  })
  const users: User[] = JSON.parse(JSON.stringify(raw))
  return <UsersPageClient initialUsers={users} />
}

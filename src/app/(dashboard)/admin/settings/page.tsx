import { prisma } from '@/lib/prisma'
import { Category } from '@/types'
import { SettingsPageClient } from '@/components/admin/SettingsPageClient'
import { AgentAccessCard } from '@/components/admin/AgentAccessCard'

export default async function SettingsPage() {
  const [raw, agents] = await Promise.all([
    prisma.category.findMany({ orderBy: { name: 'asc' } }),
    prisma.aiAgent.findMany({
      select: {
        userId: true, user: { select: { fullName: true } },
        canWrite: true, assignedOnly: true, internalNotes: true, revokedAt: true,
        canCreate: true, canUpload: true, canDownload: true,
      },
      orderBy: { createdAt: 'desc' },
    }),
  ])
  const categories: Category[] = JSON.parse(JSON.stringify(raw))
  return (
    <div className="max-w-xl space-y-5">
      <div>
        <h1 className="text-2xl font-semibold">Settings</h1>
        <p className="text-sm text-muted-foreground mt-1">Manage AI agent access and ticket categories.</p>
      </div>
      <AgentAccessCard agents={agents} />
      <SettingsPageClient initialCategories={categories} />
    </div>
  )
}

import { auth } from '@/auth'
import { TicketsPageClient } from '@/components/tickets/TicketsPageClient'

export default async function TicketsPage() {
  const session = await auth()
  const role = (session?.user as { role?: string })?.role || 'user'

  return (
    <TicketsPageClient
      userRole={role as 'admin' | 'agent' | 'user'}
    />
  )
}

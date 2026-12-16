import { prisma } from '@/lib/prisma'
import { drainWebhooks } from '@/lib/webhooks'

export const maxDuration = 60

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET
  if (!secret || request.headers.get('authorization') !== 'Bearer ' + secret) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }
  await drainWebhooks()
  await prisma.uploadPart.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - 86400000) } } })
  await prisma.webhookDelivery.deleteMany({
    where: { state: { not: 'pending' }, createdAt: { lt: new Date(Date.now() - 30 * 86400000) } },
  })
  return Response.json({ ok: true })
}

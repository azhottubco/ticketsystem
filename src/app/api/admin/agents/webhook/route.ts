import { z } from 'zod'
import { checkAdmin } from '@/lib/check-admin'
import { prisma } from '@/lib/prisma'
import { webhookEvents } from '@/lib/webhook-events'
import { destination, signingSecret } from '@/lib/webhook-http'
import { testWebhook } from '@/lib/webhooks'

const schema = z.discriminatedUnion('action', [
  z.object({ action: z.enum(['read', 'test', 'remove']), agentId: z.string().min(1) }),
  z.object({
    action: z.literal('save'), agentId: z.string().min(1),
    url: z.string().trim().min(1).max(2048), events: z.array(z.enum(webhookEvents)).min(1).max(6),
  }),
])

export async function POST(request: Request) {
  const denied = await checkAdmin(request)
  if (denied) return denied
  const parsed = schema.safeParse(await request.json().catch(() => null))
  if (!parsed.success) return Response.json({ error: 'Check the URL and choose at least one event.' }, { status: 400 })
  const input = parsed.data
  const { agentId, action } = input
  const agent = await prisma.aiAgent.findUnique({
    where: { userId: agentId, revokedAt: null, user: { role: 'agent' } },
    select: { webhook: { select: { id: true, url: true } } },
  })
  if (!agent) return Response.json({ error: 'Active agent required' }, { status: 404 })

  if (action === 'save') {
    const target = await destination(input.url).catch(() => null)
    if (!target) return Response.json({ error: 'Use a public HTTPS hostname on port 443 with an IPv4 address.' }, { status: 400 })
    const url = target.url.href
    await prisma.$transaction(async tx => {
      // Never forward previously queued notifications to a different endpoint.
      await tx.agentWebhook.deleteMany({ where: { agentId, url: { not: url } } })
      await tx.agentWebhook.upsert({
        where: { agentId }, create: { agentId, url, events: input.events },
        update: { events: input.events },
      })
    })
  } else if (action === 'remove') {
    await prisma.agentWebhook.deleteMany({ where: { agentId } })
  } else if (action === 'test') {
    if (!agent.webhook) return Response.json({ error: 'Save a webhook first.' }, { status: 400 })
    await testWebhook(agent.webhook.id)
  }

  const hook = await prisma.agentWebhook.findUnique({
    where: { agentId },
    include: { deliveries: {
      take: 20, orderBy: { createdAt: 'desc' },
      select: { id: true, createdAt: true, event: true, state: true, attempts: true, result: true },
    } },
  })
  return Response.json({
    hook, secret: hook && action === 'save' ? signingSecret(hook.id) : null,
  }, { headers: { 'Cache-Control': 'no-store' } })
}

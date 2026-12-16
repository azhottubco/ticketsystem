export const webhookEvents = [
  'ticket.created', 'ticket.assigned', 'ticket.status_changed',
  'ticket.commented', 'ticket.priority_changed', 'ticket.attachment_added',
] as const
export type WebhookEvent = typeof webhookEvents[number]

export const eventLabels: Record<WebhookEvent | 'webhook.test', string> = {
  'ticket.created': 'New ticket',
  'ticket.assigned': 'Assignment changed',
  'ticket.status_changed': 'Status changed',
  'ticket.commented': 'Comment added',
  'ticket.priority_changed': 'Priority changed',
  'ticket.attachment_added': 'Attachment added',
  'webhook.test': 'Test',
}

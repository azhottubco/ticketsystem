import { createHmac } from 'node:crypto'
import dns from 'node:dns/promises'
import https from 'node:https'
import { BlockList, isIP } from 'node:net'

const blocked = new BlockList()
for (const range of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8',
  '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24',
  '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24',
  '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
]) {
  const [address, bits] = range.split('/')
  blocked.addSubnet(address, Number(bits))
}
blocked.addAddress('168.63.129.16')

export async function destination(value: string) {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash ||
      !url.hostname.includes('.') || isIP(url.hostname) || url.hostname.includes(':')) {
    throw new Error('Invalid webhook URL')
  }
  const { address } = await dns.lookup(url.hostname, { family: 4 })
  if (isIP(address) !== 4 || blocked.check(address)) throw new Error('Invalid destination')
  return { url, address }
}

// Domain separate from session signing. Recreating an endpoint rotates its secret.
export function signingSecret(id: string) {
  const root = process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET
  if (!root) throw new Error('Missing signing configuration')
  return createHmac('sha256', root).update('ticket-webhook:v1:' + id).digest('base64url')
}

export async function postWebhook(hook: { id: string; url: string }, body: string) {
  const { url, address } = await destination(hook.url)
  const timestamp = String(Math.floor(Date.now() / 1000))
  const signature = createHmac('sha256', signingSecret(hook.id)).update(timestamp + '.' + body).digest('hex')
  // Pin this connection to the checked address, preserve TLS hostname validation and never follow redirects.
  return new Promise<number>((resolve, reject) => {
    const req = https.request(url, {
      method: 'POST', agent: false, family: 4, signal: AbortSignal.timeout(4000),
      lookup: (_host, _options, cb) => cb(null, address, 4),
      headers: {
        'Content-Type': 'application/json',
        'X-Ticket-Timestamp': timestamp,
        'X-Ticket-Signature': 'sha256=' + signature,
      },
    }, res => {
      resolve(res.statusCode ?? 0)
      res.destroy()
    })
    req.on('error', reject)
    req.end(body)
  })
}

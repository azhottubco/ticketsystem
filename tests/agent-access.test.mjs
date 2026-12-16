// Run only against a disposable local app and database with outgoing mail disabled.
import assert from 'node:assert/strict'
import { randomUUID, createHmac, createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import bcrypt from 'bcryptjs'
import pg from 'pg'

const base = process.env.AGENT_TEST_URL

test('agent key lifecycle, permissions, assignment and attribution', { skip: !base }, async t => {
  const url = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL
  for (const endpoint of [base, url]) {
    assert.ok(['localhost', '127.0.0.1'].includes(new URL(endpoint).hostname))
  }
  const db = new pg.Pool({ connectionString: url })
  const id = randomUUID()
  const password = randomUUID()
  const adminId = 'admin-' + id
  const customerId = 'user-' + id
  const agentIds = []
  t.after(async () => {
    try {
      await db.query('DELETE FROM "Ticket" WHERE "createdById"=$1', [customerId])
      await db.query('DELETE FROM "AiAgent" WHERE "userId"=ANY($1)', [agentIds])
      await db.query('DELETE FROM "User" WHERE id=ANY($1)', [[adminId, customerId, ...agentIds]])
    } finally {
      await db.end()
    }
  })

  async function login(userId, role) {
    const email = userId + '@example.invalid'
    await db.query('INSERT INTO "User" (id,email,password,role,"updatedAt") VALUES ($1,$2,$3,$4,now())',
      [userId, email, await bcrypt.hash(password, 4), role])
    const csrf = await fetch(base + '/api/auth/csrf')
    function cookies(response) {
      const jar = new Map()
      for (const cookie of response.headers.getSetCookie()) {
        jar.set(cookie.split('=')[0], cookie.split(';')[0])
      }
      return [...jar.values()].join('; ')
    }
    const { csrfToken } = await csrf.json()
    const result = await fetch(base + '/api/auth/callback/credentials', {
      method: 'POST', redirect: 'manual', headers: { cookie: cookies(csrf) },
      body: new URLSearchParams({ csrfToken, email, password }),
    })
    assert.ok(cookies(result).includes('session-token='))
    return { cookie: cookies(result) }
  }

  async function api(headers, path, method = 'GET', body, expected = 200) {
    const response = await fetch(base + '/api/' + path, {
      method, headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    assert.equal(response.status, expected, method + ' ' + path + ' returned ' + response.status)
    if (expected === 204) return
    return response.json()
  }
  const bearer = key => ({ Authorization: 'Bearer ' + key })
  const admin = await login(adminId, 'admin')
  const customer = await login(customerId, 'user')
  const agents = 'admin/agents'
  async function createAgent(options) {
    const result = await api(admin, agents, 'POST', options, 201)
    agentIds.push(result.userId)
    return { userId: result.userId, headers: bearer(result.key) }
  }

  await db.query('INSERT INTO "Ticket" (id,title,description,"createdById","updatedAt") VALUES ($1,$2,$3,$4,now())',
    [id, 'Example ' + id, 'Test ticket', customerId])
  const path = 'tickets/' + id
  const comments = path + '/comments'
  await api({}, 'tickets', 'GET', undefined, 401)
  await api(customer, agents, 'POST', { name: 'Denied' }, 403)
  const reader = await createAgent({ name: 'Reader', assignedOnly: false })
  const writer = await createAgent({ name: 'Writer', canWrite: true })
  const notes = await createAgent({ name: 'Notes', assignedOnly: false, canWrite: true, internalNotes: true })
  const { headers, userId } = writer
  const hooks = agents + '/webhook'
  const port = process.env.WEBHOOK_TEST_PORT
  const requests = []
  const secrets = {}
  if (port) {
    const receiver = createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      const timestamp = req.headers['x-ticket-timestamp']
      const signature = createHmac('sha256', secrets[req.url]).update(timestamp + '.' + body).digest('hex')
      requests.push({ path: req.url, body, valid: req.headers['x-ticket-signature'] === 'sha256=' + signature })
      res.writeHead(requests.length === 1 ? 503 : 204).end()
    })
    await new Promise(resolve => receiver.listen(Number(port), '127.0.0.1', resolve))
    t.after(() => receiver.close())
    const events = ['ticket.created', 'ticket.assigned', 'ticket.commented', 'ticket.status_changed', 'ticket.priority_changed']
    const save = { action: 'save', agentId: userId, events }
    await api(customer, hooks, 'POST', { action: 'read', agentId: userId }, 403)
    await api(headers, hooks, 'POST', { action: 'read', agentId: userId }, 401)
    for (const url of ['http://receiver.invalid', 'https://127.0.0.1', 'https://localhost']) {
      await api(admin, hooks, 'POST', { ...save, url }, 400)
    }
    for (const agentId of [userId, reader.userId]) {
      const { secret } = await api(admin, hooks, 'POST', {
        ...save, agentId, url: 'https://receiver.invalid/' + agentId,
      })
      secrets['/' + agentId] = secret
    }
    await api(admin, hooks, 'POST', { action: 'test', agentId: userId })
    await delay(3000)
    const log = await api(admin, hooks, 'POST', { action: 'read', agentId: userId })
    assert.equal(log.secret, null)
    assert.equal(log.hook.deliveries[0].state, 'delivered')
    assert.equal(log.hook.deliveries[0].attempts, 2)
    assert.equal(requests[0].body, requests[1].body)
    await api(customer, 'tickets', 'POST', { title: 'Test example', description: 'Webhook routing test' }, 201)
    await api({}, 'cron/webhooks', 'GET', undefined, 401)
  }
  const update = { status: 'in_progress' }
  await api(reader.headers, path, 'PATCH', update, 403)
  await api(reader.headers, comments, 'POST', { body: 'No' }, 403)
  await api(headers, path, 'GET', undefined, 404)
  await api(headers, path, 'PATCH', update, 404)
  await api(headers, comments, 'GET', undefined, 404)
  await api(headers, comments, 'POST', { body: 'No' }, 404)
  assert.equal((await api(headers, 'tickets')).count, 0)
  await api(admin, path, 'PATCH', { assignedToId: userId })
  const list = await api(headers, 'tickets?status=open&search=' + id)
  assert.equal(list.count, 1)
  assert.equal(list.data[0].id, id)
  assert.ok(!('email' in list.data[0].creator))
  await api(headers, 'tickets?limit=-1', 'GET', undefined, 400)
  await api(headers, path, 'PATCH', { ...update, title: 'Unauthorized' }, 400)
  await api(headers, path, 'PATCH', { status: 'invalid' }, 400)
  await api(headers, path, 'DELETE', undefined, 401)
  await api(headers, 'tickets', 'POST', {}, 403)
  await api(headers, agents, 'POST', { name: 'Denied' }, 401)
  await api(headers, path + '/attachments', 'GET', undefined, 403)
  await api(headers, path, 'PATCH', update)
  const ticket = await api(reader.headers, path)
  assert.equal(ticket.status, 'in_progress')
  assert.equal(ticket.history.find(h => h.field === 'status').changedById, userId)
  await api(headers, comments, 'POST', { body: '  ' }, 400)
  await api(headers, comments, 'POST', { body: 'Private', isInternal: true }, 403)
  await api(headers, comments, 'POST', { body: 'Fake', authorId: adminId }, 400)
  const reply = await api(headers, comments, 'POST', { body: 'Public' }, 201)
  assert.equal(reply.author.fullName, 'Writer (AI)')
  assert.equal(reply.authorId, userId)
  await api(notes.headers, comments, 'POST', { body: 'Private', isInternal: true }, 201)
  assert.equal((await api(notes.headers, comments)).length, 2)
  for (const client of [headers, customer, reader.headers]) {
    assert.deepEqual((await api(client, comments)).map(c => c.body), ['Public'])
  }
  const resolved = await api(headers, path, 'PATCH', { status: 'resolved' })
  assert.ok(resolved.resolvedAt)
  if (port) {
    await api(admin, path, 'PATCH', { priority: 'high' })
    await api(admin, path, 'PATCH', { priority: 'high' })
    await delay(500)
    assert.ok(requests.every(r => r.valid && !r.body.includes('Public') && !r.body.includes('Private')))
    const eventsFor = agentId => requests.filter(r => r.path === '/' + agentId).map(r => JSON.parse(r.body).event).sort()
    assert.deepEqual(eventsFor(userId), ['ticket.assigned', 'ticket.priority_changed', 'webhook.test', 'webhook.test'])
    assert.deepEqual(eventsFor(reader.userId), [
      'ticket.assigned', 'ticket.commented', 'ticket.created', 'ticket.priority_changed', 'ticket.status_changed', 'ticket.status_changed',
    ])
  }
  await api(admin, 'users/' + userId, 'DELETE', undefined, 403)
  const replacement = await api(admin, agents, 'PATCH', { userId })
  await api({ ...admin, ...headers }, path, 'GET', undefined, 401)
  await api(bearer(replacement.key), path)
  const intake = bearer(replacement.key)
  const grants = { userId, canWrite: true, canCreate: true, canUpload: true, canDownload: false }
  await api(customer, agents, 'PUT', grants, 403)
  await api(admin, agents, 'PUT', grants, 204)
  const message = { title: 'From the mailbox', description: 'Incoming email with attachments' }
  const once = { ...intake, 'Idempotency-Key': id }
  const imported = await api(once, 'tickets', 'POST', message, 201)
  assert.equal(imported.createdById, userId)
  assert.equal(imported.assignedToId, userId)
  assert.equal((await api(once, 'tickets', 'POST', message)).id, imported.id)
  const files = 'tickets/' + imported.id + '/attachments'
  async function upload(data, expected, fields = {}, auth = intake, type = 'text/plain') {
    const form = new FormData()
    form.set('file', new Blob([data], { type }), 'mail.txt')
    for (const [key, value] of Object.entries(fields)) form.set(key, String(value))
    const response = await fetch(base + '/api/' + files, { method: 'POST', headers: auth, body: form })
    assert.equal(response.status, expected, 'Attachment request expected ' + expected + ', got ' + response.status)
    return response.json()
  }
  await upload('example', 403, {}, reader.headers)
  await upload('example', 404, {}, customer)
  await upload('example', 415, {}, intake, 'text/html')
  const first = await upload('example', 201)
  assert.equal(first.uploadedById, userId)
  assert.equal(first.url, '/api/' + files + '/' + first.id)
  assert.equal((await upload('example', 200)).id, first.id)
  assert.equal((await api(intake, files)).length, 1)
  const download = (headers, file = first) => fetch(base + file.url, { headers })
  assert.equal((await download(intake)).status, 403)
  assert.equal((await download(customer)).status, 404)
  assert.equal((await download({})).status, 401)
  assert.equal(await (await download(admin)).text(), 'example')
  await api(admin, agents, 'PUT', { ...grants, canDownload: true }, 204)
  const data = randomBytes(10 * 1024 * 1024)
  const digest = createHash('sha256').update(data).digest('hex')
  const step = 3 * 1024 * 1024
  let large
  for (let part = 0; part < 4; part++) {
    large = await upload(data.subarray(part * step, (part + 1) * step), part === 3 ? 201 : 202,
      { digest, parts: 4, part })
  }
  const result = await download(intake, large)
  assert.equal(result.status, 200)
  assert.equal(createHash('sha256').update(new Uint8Array(await result.arrayBuffer())).digest('hex'), digest)
  await api(admin, 'tickets/' + imported.id, 'PATCH', { assignedToId: null })
  assert.equal((await download(intake)).status, 404)
  await upload('another', 404)
  await api(admin, 'tickets/' + imported.id, 'PATCH', { status: 'closed' })
  assert.equal((await download(admin)).status, 404)
  await api(admin, agents, 'DELETE', { userId }, 204)
  if (port) assert.equal((await db.query('SELECT * FROM "AgentWebhook" WHERE "agentId"=$1', [userId])).rowCount, 0)
  await api(bearer(replacement.key), path, 'GET', undefined, 401)
  assert.equal((await api(customer, comments))[0].authorId, userId)
})

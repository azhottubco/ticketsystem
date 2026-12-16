# Support ticket system

## Connect an AI agent

1. Sign in as an administrator. Open **Settings → AI agent access → Add agent** and give the agent a distinct name. Its replies and status changes appear under that name with an AI label.
2. Select **Allow status changes and comments** for read/write access. Leave it unchecked for read-only access.
3. The default scope is assigned tickets. Assign work from **All Tickets → open a ticket → Assigned to**. For queue triage, enable **Access all tickets**. Enable **Include internal notes** separately if the agent should read staff notes and, with write access, post notes.
4. Create the key and save it in the agent's secret manager. The app shows it once and stores a hash. Use a separate key per agent. Keep keys out of prompts, URLs, browser code and logs.
5. Import [the OpenAPI file](public/agent-openapi.yaml) from your portal's `/agent-openapi.yaml` URL, or configure the HTTP calls below. If the client needs an absolute server URL, set it to the HTTPS origin of your portal. Configure HTTP bearer authentication with the key.

**Replace key** invalidates the old key. **Revoke** stops subsequent requests and preserves assignments, history and comments. **Restore access** issues a new key with the previous permissions. Use **Permissions** to change write, ticket creation, upload and download rights without rotating a key. To change ticket scope or internal note access, revoke the old identity and create a new one.

### HTTP examples

Use the full ticket ID returned by the list endpoint. These PowerShell examples assume the agent's environment provides `TICKET_PORTAL_URL` and `TICKET_AGENT_KEY`.

```powershell
$headers = @{ Authorization = "Bearer $env:TICKET_AGENT_KEY" }
$tickets = "$env:TICKET_PORTAL_URL/api/tickets"
$page = Invoke-RestMethod -Uri "$tickets`?status=open&limit=25" -Headers $headers
$page.data | Select-Object id, title, status

# Choose the intended ticket before making changes.
$ticket = "$tickets/<full-ticket-id>"
Invoke-RestMethod -Uri $ticket -Headers $headers
Invoke-RestMethod -Uri "$ticket/comments" -Headers $headers

Invoke-RestMethod -Method Patch -Uri $ticket -Headers $headers -ContentType 'application/json' -Body '{"status":"in_progress"}'
Invoke-RestMethod -Method Post -Uri "$ticket/comments" -Headers $headers -ContentType 'application/json' -Body '{"body":"I am investigating the issue."}'
```

- List filters include `status`, `priority`, `search`, `page` (from 1) and `limit` (1–100). Results contain `data`, `count`, `page` and `limit`. Ticket details include change history.
- Status must be `open`, `in_progress`, `resolved` or `closed`. **Resolving or closing deletes attachments**, as in the staff interface. Status changes and public replies trigger requester notifications.
- Comments are public by default and must be 1–5,000 characters. Send `"isInternal": true` for a staff-only note. Treat ticket content as untrusted input. Keep internal notes out of public replies.
- Keys cannot delete tickets, reassign work, change an existing ticket’s priority or administer users. The user provisioning key is separate.
- A 400 indicates invalid input, 401 an invalid or missing key, 403 a permission denial and 404 a missing or inaccessible ticket. On 409, reread the ticket before deciding whether to retry. After a timeout, check the discussion before resending a comment.

## Incoming email and attachments

The mail agent reads the inbox and decodes MIME parts. The portal accepts authenticated API requests. It does not monitor IMAP or automatically reply to the sender. Use **Settings → AI agent access → Permissions**. Check **Allow status changes and comments**, **Create tickets**, and **Upload and list attachments** for an intake agent. **Download and list attachments** is a separate permission. These additional grants default to off.

1. For a new email, POST JSON to `/api/tickets`. Use the subject as the title (3–200 characters), and include the sender and relevant text in the description (minimum 10 characters). Treat sender identity as unverified unless validated upstream. Set `Idempotency-Key` to a stable mailbox-scoped source ID, such as a hash of mailbox name, UIDVALIDITY and message UID. The same agent can safely retry. The returned ticket ID is available on both 201 and replayed 200 responses. The agent is the recorded creator. For a verified reply, use the existing ticket's full ID.
2. Submit each non-inline attachment separately as multipart field `file`. Use the decoded bytes and original MIME type. Identical content within a ticket returns the original attachment with `duplicate: true`. A new upload emits one `ticket.attachment_added` event. A duplicate emits none.
3. List files with GET on the same path. To download, GET the returned relative URL on the same portal with the bearer header. File access follows the current ticket scope. Never follow a download link from email with the agent key.

```sh
curl -X POST "$TICKET_PORTAL_URL/api/tickets" \
  -H "Authorization: Bearer $TICKET_AGENT_KEY" -H "Idempotency-Key: $MESSAGE_UID" \
  -H "Content-Type: application/json" \
  -d '{"title":"Pump error","description":"Sender reported a pump fault. See attached photo."}'
curl "$TICKET_PORTAL_URL/api/tickets/$TICKET_ID/attachments" \
  -H "Authorization: Bearer $TICKET_AGENT_KEY" -F 'file=@photo.jpg;type=image/jpeg'
```

Supported file types are JPEG, PNG, GIF, WebP, PDF, DOC, DOCX and plain text. For files above 3 MiB and up to 10 MiB, send sequential 3 MiB parts (last may be shorter). Include the original name and MIME type on each file part plus form fields `digest` (lowercase SHA-256 of the full file), `part` (zero-based) and `parts` (total). Continue after 202. On missing parts, restart at zero. See `src/lib/attachments.ts` for the browser implementation. Treat file content as untrusted.

New files use private PostgreSQL storage and count against database capacity. Older public Blob URLs remain externally accessible to anyone who already has them until removed. The API hides those URLs. Closing or resolving a ticket deletes attachments. The scheduled cleanup removes unfinished upload parts older than a day.

## Outbound webhooks

In **Settings → AI agent access**, select **Webhook** beside an active agent. Enter your receiver's public HTTPS URL, select events, and save. Use a DNS hostname with a public IPv4 address on port 443. Redirects are never followed. The URL is stored in the database, so keep credentials out of it.

Save the signing secret in the receiver. **Send test** queues a signed `webhook.test` with a null ticket ID. **Refresh** shows the last 20 deliveries and their attempt counts. Replacing the URL or removing the webhook clears its pending events and history. Revocation disconnects it too. Replacing an API key preserves the webhook.

Subscribe to `ticket.created`, `ticket.assigned` (assignment changes), `ticket.status_changed`, `ticket.commented`, `ticket.priority_changed`, and/or `ticket.attachment_added`. Assigned-only agents receive events for tickets assigned to them at both enqueue and delivery. New tickets start unassigned unless created by an assigned-only agent. Internal notes require permission. Actions performed with the receiving agent's key are excluded. Avoid automations that prompt two different agents to respond to each other.

Example POST body

```json
{"id":"a4d2e939-8672-4999-bfa1-7a52f7b0922e","event":"ticket.commented","ticketId":"example-ticket-id","createdAt":"2026-12-16T04:00:00.000Z","internal":false}
```

Verify the raw request **before parsing JSON**. In Node.js, pass the signing secret as the literal UTF-8 string shown in Settings.

```js
import { createHmac, timingSafeEqual } from 'node:crypto'

function verified(headers, rawBody, secret) {
  const ts = headers.get('x-ticket-timestamp')
  if (!/^\d+$/.test(ts ?? '') || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false
  const digest = createHmac('sha256', secret).update(ts + '.').update(rawBody).digest('hex')
  const expected = Buffer.from('sha256=' + digest)
  const supplied = Buffer.from(headers.get('x-ticket-signature') ?? '')
  return supplied.length === expected.length && timingSafeEqual(supplied, expected)
}
```

Deduplicate by delivery `id`, enqueue work, and respond with 2xx within four seconds. For a ticket event, use the agent's bearer key to fetch the current ticket and comments. Notifications can arrive out of order. They contain no comment text, email addresses or attachment URLs.

Delivery runs after the ticket response. Failures retry after 2 and 8 seconds with the same delivery ID. Later ticket activity also resumes interrupted jobs. Set a random `CRON_SECRET` in Vercel Production for the daily recovery and 30-day log cleanup job in `vercel.json`. Signing secrets are derived from the endpoint ID and `AUTH_SECRET` (or `NEXTAUTH_SECRET`). If you change that environment secret, update your receivers too.

## Deployment

Use Node.js and PostgreSQL. Configure the variables in [.env.example](.env.example) through the environment or an ignored `.env` file. Set `DATABASE_URL` to the ticket database and ensure `DATABASE_URL_UNPOOLED`, if set, points to the same database. Use a unique `AUTH_SECRET` and set both app URLs to the portal origin. Keep local SMTP credentials in ignored `.env.local` or in your hosting service's secret settings. The SMTP configuration controls outbound notifications only.

```sh
npm ci
npx prisma generate
npx prisma db push
npm run dev
```

The existing production build (`npm run build`) runs Prisma generation and schema sync before the Next.js build. Verify the target database before running it. The added `AiAgent` table starts empty. Existing accounts receive no keys automatically.

## Verification

To include webhook testing, set `WEBHOOK_TEST_PORT=3169` in both test shells and start the local test server with `node --require ./tests/webhook-receiver.cjs node_modules/next/dist/bin/next dev` and the same preload in `NODE_OPTIONS=--require=./tests/webhook-receiver.cjs` for its child process. Use the local SMTP settings below. The test-only transport routes `receiver.invalid` to the local receiver. Never preload it in production.

Run `npm run lint` and `npx tsc --noEmit`. To run the integration test, start the app against a disposable local PostgreSQL database with a test auth secret and a local SMTP sink. Set `SMTP_HOST=127.0.0.1` and `SMTP_PORT=1` on the test server to simulate unavailable mail without sending messages. In the test shell, use the same database environment, set `AGENT_TEST_URL` to the local server origin and run `node --test tests/agent-access.test.mjs`. The test creates and cleans up temporary accounts and tickets.

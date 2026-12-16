# Support ticket system

## Connect an AI agent

1. Sign in as an administrator. Open **Settings → AI agent access → Add agent** and give the agent a distinct name. Its replies and status changes appear under that name with an AI label.
2. Select **Allow status changes and comments** for read/write access. Leave it unchecked for read-only access.
3. The default scope is assigned tickets. Assign work from **All Tickets → open a ticket → Assigned to**. For queue triage, enable **Access all tickets**. Enable **Include internal notes** separately if the agent should read staff notes and, with write access, post notes.
4. Create the key and save it in the agent's secret manager. The app shows it once and stores a hash. Use a separate key per agent. Keep keys out of prompts, URLs, browser code and logs.
5. Import [the OpenAPI file](public/agent-openapi.yaml) from your portal's `/agent-openapi.yaml` URL, or configure the HTTP calls below. If the client needs an absolute server URL, set it to the HTTPS origin of your portal. Configure HTTP bearer authentication with the key.

**Replace key** invalidates the old key. **Revoke** stops subsequent requests and preserves assignments, history and comments. **Restore access** issues a new key with the previous permissions. To change permissions, revoke the old identity, create a new one and move any assignments.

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
- Keys cannot create or delete tickets, reassign work, change priorities, access attachments directly or administer users. The user provisioning key is separate.
- A 400 indicates invalid input, 401 an invalid or missing key, 403 a permission denial and 404 a missing or inaccessible ticket. On 409, reread the ticket before deciding whether to retry. After a timeout, check the discussion before resending a comment.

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

Run `npm run lint` and `npx tsc --noEmit`. To run the integration test, start the app against a disposable local PostgreSQL database with a test auth secret and a local SMTP sink. Set `SMTP_HOST=127.0.0.1` and `SMTP_PORT=1` on the test server to simulate unavailable mail without sending messages. In the test shell, use the same database environment, set `AGENT_TEST_URL` to the local server origin and run `node --test tests/agent-access.test.mjs`. The test creates and cleans up temporary accounts and tickets.

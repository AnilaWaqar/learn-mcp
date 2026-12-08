# Step 15 notes: Events

**Live server:** https://learn-mcp-step-15.anilawaqar-mcp.workers.dev/mcp

The step 14 multi-tenant sales server (widgets, skills over MCP, per-user state in Durable Objects, background bulk imports on Queues, year-end sales reports on Cloudflare Workflows exposed as MCP tasks), now adding business events through the MCP Events extension.

## Prompt 1: the copy and the resources (2026-12-08)

### The copy (done)

- Copied step 14's source and config into `step-15-events/`: `src/`, `widgets/`, `scripts/`, `test/`, `tests/`, `db/`, `policies/`, `auth-migrations/`, `evals/`, `TENANCY.md`, `sample-import.csv`, `.dev.vars.example`, `package.json`, `package-lock.json`, `tsconfig.json`, `vitest.config.ts`, `wrangler.jsonc` and `worker-configuration.d.ts`.
- **Not copied:** the bootcamp's `README.md` (this folder's own is unchanged), `NOTES.md`, `node_modules/`, `.wrangler/`, `dist/`, step 14's `.dev.vars` and `.dev.vars.step-14`, and step 14's screenshots (`screenshots/`, `claude.png`, `chatgpt.png`).
- Every `step-14` name became `step-15` (21 files). These include:
  - the Worker (`learn-mcp-step-15`), the package name (also in `package-lock.json`) and the MCP server name
  - the `server:` line in both skills and in the generated playbook skill
  - the origin example in `src/auth.ts`, the setup comments, and the branch and env-file names in scripts and tests
  - **the queues:** `learn-mcp-step-15-order-imports` and `learn-mcp-step-15-order-imports-dlq`
  - **the Workflow:** `learn-mcp-step-15-generate-sales-report` (in `wrangler.jsonc` and `src/report-workflow.ts`)

  A queue has one consumer, and Workflow names are per account, so step 14 keeps its own messages and runs.
- "Step 14" in prose that means *this* step became "step 15":
  - the first line of `.dev.vars.example`, `scripts/seed.ts` and `scripts/sso-register.ts`
  - the `compatibility_date` comment, and the Workflow comment, which now says step 16's copy gets its own name
  - the package description, which now says what step 15 adds

  Comments that say where a feature came from, such as "(step 14)" on the Tasks code, were left as they are.
- There is no `BETTER_AUTH_URL` to rename: the auth origin comes from the request.
- The Durable Object, the queue consumers and the Workflow come along unchanged. As a new Worker, step 15 gets its own Durable Object namespace and its own Workflow.

### compatibility_date: still 2026-11-30

Today is 2026-12-07 in UTC (2026-12-08 in Pakistan). The pinned Wrangler is still 4.168.0. I tested a throwaway Worker with `wrangler dev`:

| Date | Result |
| --- | --- |
| 2026-12-07 | Refused: "the newest date supported by this server binary is 2026-11-30" |
| 2026-11-30 | Runs (`GET /` 200) |

So `compatibility_date` stays **2026-11-30**, and the comment in `wrangler.jsonc` says why. There is no `nodejs_compat` flag.

### npm install and typecheck

- `npm install`: done. The same 4 high-severity advisories as steps 10 to 14 (`ws`, pinned by `miniflare`; local tooling only, never in the deployed Worker). Same decision as before: left as they are, revisit in step 16.
- `npm run typecheck`: **passes**.
- `.dev.vars`, `.dev.vars.step-15` and `node_modules/` are git-ignored (checked with `git check-ignore`).

### Cloudflare resources on the second account (`d7b17bae…`)

`wrangler whoami` confirmed the second account first. Before creating anything I checked the free-plan limits: D1 had 4 of 10 and Hyperdrive 8 of 10.

- **D1** `learn-mcp-step-15-auth` (`7b4a6be1-5790-411d-be57-3e5a64d12376`). All 4 auth migrations are applied remotely (`0001_better_auth` to `0004_sso_provider`, checked in `d1_migrations`). Now 5 of 10.
- **KV** `learn-mcp-step-15-cache` (`1b6066f0305743e08d519224b63ded61`).
- **Queues** `learn-mcp-step-15-order-imports` and `learn-mcp-step-15-order-imports-dlq`.
- The D1 and KV ids are in `wrangler.jsonc`, replacing step 14's. The Workflow needs nothing created first: deploying creates it.
- **Hyperdrive** `learn-mcp-step-15` (`f82a0acab4d2455583c5f64dbd0adedf`): `stockroom_app` on the `step-15` branch's direct host, `neondb`, caching disabled.
- **Hyperdrive** `learn-mcp-step-15-dedicated-1` (`09a6d78a6a0d4994a23b250dcbfab293`): the same host, `tenant_dedicated_1`, caching disabled.
- I checked both with `wrangler hyperdrive get`: right host (`ep-long-river`), database and user, and `caching.disabled: true`. A script built the connection strings from `.dev.vars.step-15` and never printed them. The ids are in `wrangler.jsonc`.
- **Hyperdrive is now 10 of 10, the free plan's limit.** Step 16 will need a choice first (for example, delete an already-graded step's configs, or a second account), see `docs/costs-and-cleanup.md`. Nothing was deleted.

### Neon (`learn-mcp-3`, `wild-smoke-96825938`)

The learner signed in to the Neon Console herself; I created the branches there.

| Branch | From | Endpoint | Used by |
| --- | --- | --- | --- |
| `step-15` (`br-muddy-feather-bgelo92f`) | `step-14` | `ep-long-river-bgh8pzdd` | **Production** (`.dev.vars.step-15`) |
| `step-15-dev` (`br-long-mouse-bgs6blwa`) | `step-15` | `ep-lingering-silence-bgm3bw29` | **Development** and the tests (`.dev.vars`) |

- Both have **Auto-delete: Never** (the console's default is "After 1 day"). `learn-mcp-3` now has 5 of the free plan's 10 branches.
- A branch inherits its parent's data, migrations and passwords. `migrate.ts --all` on both: **0 applied, 15 already applied**, in `neondb` and `tenant_dedicated_1`. `step-15` also has step 14's production companies (Alice's and Bob's), but step 15 has its own D1, so people sign up again and are seeded afresh, as before.
- **Env files** (both git-ignored), built by a script that printed nothing secret:
  - `.dev.vars.step-15`: step 14's owner strings with the host changed to `ep-long-river`, and a new `APP_ROLE_PASSWORD`.
  - `.dev.vars`: the same with the `ep-lingering-silence` host, its own new `APP_ROLE_PASSWORD`, the two local Hyperdrive strings as `stockroom_app`, and a new `BETTER_AUTH_SECRET`.
- `app-role.ts` on each branch: logged in as `stockroom_app`; superuser false, bypasses row-level security false. The new passwords live only on the step 15 branches, so step 14's branches and Hyperdrive are unchanged.
- **For the deploy (prompt 6):** production needs its own `BETTER_AUTH_SECRET` via `wrangler secret put` (step 14's first deploy failed with error 1101 without it).

### Tests (2026-12-08)

**`npm test` on `step-15-dev`: 494 of 494 passed, in 34 files** (799 s). That's the same count as step 14's last full run. Typecheck passes too.

**Prompt 1 is done.** Not started yet, on purpose: the Events extension itself (prompts 2 to 6). Nothing is deployed yet; the live URL goes at the top of this file after the deploy in prompt 6.

## Prompt 2: the Events extension and the plan (2026-12-08)

### What I read

- [MCP: Events](https://modelcontextprotocol.io/extensions/events/overview): SEP-3415 is Final, and the extension (`io.modelcontextprotocol/events`) is in **Beta**. It needs protocol revision 2026-07-28.
- The full specification: `specification/beta/events/events.mdx` in [modelcontextprotocol/ext-events](https://github.com/modelcontextprotocol/ext-events).
- The [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix), checked today.

### How it works

- **Capability.** The server lists `io.modelcontextprotocol/events` under `capabilities.extensions` in `server/discover`. A client may declare it in each request's `_meta["io.modelcontextprotocol/clientCapabilities"]`. A server without it answers `events/*` with `-32601`. Every `events/*` request comes from the client: the server never starts the conversation.
- **Discovery.** `events/list` returns each event type: `name`, `description`, `delivery` (any non-empty subset of `poll`, `push`, `webhook`), `inputSchema` (subscription arguments, such as filters) and `payloadSchema`. Schemas only grow (new optional fields); a breaking change gets a new event name.
- **An occurrence** is `{eventId, name, timestamp, data, cursor}`. `eventId` is stable for one real-world event, so a client drops a copy it has already seen in the same subscription.
- **Cursors** are opaque positions owned by the client. `null` means "start from now". After a gap the server answers `truncated: true` with a fresh cursor. `maxAgeMs` limits how far back a replay goes. Delivery is at least once, never exactly once.
- **The three ways a client receives events:**
  - **Poll** (`events/poll {name, arguments, cursor}`): the client asks; the answer is `{events, cursor, truncated, hasMore, nextPollMs}`. There is no subscribe step, and the server keeps no state per client. This suits a stateless server.
  - **Push** (`events/stream`): one long-lived request per subscription. The server answers with an SSE stream: `notifications/events/active`, then `notifications/events/event` as things happen, plus heartbeats. Closing the request ends it.
  - **Webhook** (`events/subscribe` and `events/unsubscribe`): the client registers an https callback URL and its own `whsec_` secret. The server POSTs each event, signed with Standard Webhooks HMAC (`webhook-id`, `webhook-timestamp`, `webhook-signature`, plus `X-MCP-Subscription-Id`). The subscription has a TTL: the client suggests one and the server grants `refreshBefore`. The key is `(principal, url, name, arguments)`, so it needs a signed-in user. Before the first delivery the server must check that the endpoint wants it, for example with a `verification` challenge it echoes back. The server checks each URL against private addresses **at delivery time** and never follows redirects.
- **Security in the spec.** Payloads are untrusted, like tool results. Payloads stay minimal (IDs, not full records). Permission is checked when subscribing, checked again when delivering (a `terminated` signal if it's gone), and receiving an event never authorizes an action.

### Client support (checked today)

| Client | Events |
| --- | --- |
| Claude (web), Claude Desktop, Claude Code | **No support** (Claude web has Apps, Skills and Tasks) |
| ChatGPT | **Webhook** only |
| MCP Inspector | No support |
| Others | OpenCode push; fast-agent poll and push; Hermes, OpenClaw and Eve webhook |

So in Claude the events must reach the model through the `list_recent_events` fallback tool. In ChatGPT, webhook is worth building. The SDK (`@modelcontextprotocol/server` 2.4.0) and `agents` 0.34.1 have nothing for Events, so the methods are written by hand with `server.server.setRequestHandler`, as `tasks/get` was in step 14.

### The plan

**Where orders are made.** `create_order`, `submit_draft` and the bulk-import consumer all call the same `createOrder(tx, …)` in `src/sales.ts`, inside one tenant transaction. That is the one place an event is written.

**1. Two event types**

| Event | Subscription arguments | Payload (`data`) | `eventId` |
| --- | --- | --- | --- |
| `order.created` | `min_total` (optional) | `order_id`, `total`, `currency`, `customer_name`, `created_at` | the outbox row's id |
| `sales.threshold_reached` | none | `month` (`YYYY-MM`), `total`, `threshold`, `currency` | `sales.threshold_reached:<month>:<threshold>`, so one month and one target is one event, however many orders pass it |

- No email, address, lines or customer id: a client fetches more through `list_orders`. `customer_name` is outside text, and the descriptions say it is data, not instructions.
- **The threshold:** `sales_threshold` already exists in company settings, but it means "a large sale is one order of X". So a new setting, `monthly_sales_target`, changed through `update_company_settings` (admins only, as now). Empty means the event is off for that company.

**2. Written in the same transaction (transactional outbox)**

- A new migration `0016_event_outbox.sql` adds `event_outbox`: `seq` (the cursor), `event_id`, `org_id`, `name`, `data` (jsonb), `occurred_at`, `published_at`. It has row-level security forced like every business table, and a unique key on `(org_id, event_id)`.
- Inside `createOrder`, after the lines are written:
  - one `order.created` row
  - then it adds up this month's orders. If the total has crossed `monthly_sales_target`, it inserts `sales.threshold_reached` with `ON CONFLICT DO NOTHING`, so the event is sent **once per month and target**.
- A rolled-back order rolls back its events. A committed order always has them.

**3. Publishing through a Queue**

- After the commit, the tool sends `{eventIds, orgId, userId, requestId}` (the tenant envelope) to a new queue, `learn-mcp-step-15-events` (with a dead-letter queue, `learn-mcp-step-15-events-dlq`), and returns at once. A slow webhook never holds up `create_order`.
- If that send fails after the commit, a **cron trigger every minute** finds outbox rows that have been unpublished for more than a minute and sends them again. No event is lost.
- **The consumer:**
  - It re-reads each event under that company's row-level security.
  - It lists the company's **current members from D1**, which is the authority check at delivery time.
  - For each member, it asks their `UserState` for webhook subscriptions to that event.
  - It POSTs the signed delivery, then marks the outbox row published.

**4. Where subscriptions live (the trade-off is for prompt 4)**

- My plan follows the README: each user's webhook subscriptions live in their own `UserState` (`org:<orgId>:user:<userId>`), and so does the record of which eventIds were already delivered to each subscription.
- A company-wide event finds subscribers through the member list. That list is also the authority check: a removed member gets nothing, and their subscriptions are ended with a `terminated` envelope.
- The other choice (one Durable Object per company) will be weighed in prompt 4.

**5. Delivery modes offered: poll and webhook, not push**

- **Poll:** `events/poll` reads `event_outbox` with `seq > cursor`, under the caller's company's row-level security. It suits a stateless Worker.
- **Webhook:** this is ChatGPT's mode.
  - `events/subscribe` and `events/unsubscribe` keep the subscription in the caller's `UserState`. The key is `(user, url, name, arguments)`, and the TTL is at most 24 hours (I'll grant no "never expires").
  - The callback URL gets a `verification` challenge before the first delivery.
  - **URL checks, done in the code at subscribe and at every delivery:**
    - `https` only, and port 443 only
    - no IP-literal host in a private, local, link-local or reserved range
    - the hostname resolved over DNS-over-HTTPS, and refused if any address is private
    - `redirect: "manual"`, so redirects are never followed
  - Retries: 4 attempts with backoff (the queue's retries).
- **Push is not offered.** Each `events/stream` holds a request open per subscription, which a stateless `createMcpHandler` Worker can't do without moving every stream into a Durable Object. No client we test with (Claude, ChatGPT) supports push either. `delivery` lists `["poll", "webhook"]`. This is recorded as a decision, and a Durable Object could add push later.

**6. Duplicates**

- At-least-once delivery from the queue means copies can arrive.
- The `eventId` is stable, the outbox insert is idempotent, and each subscription keeps the eventIds it has already delivered (for a while), so a redelivered message sends nothing twice.
- A receiver also deduplicates on `webhook-id`, which stays the same across retries.

**7. Tenant isolation**

- Every outbox row carries `org_id` under forced row-level security.
- Every queue message carries the tenant envelope and is re-checked.
- Subscriptions are named from the verified token.
- `events/poll` can only see the caller's own company.
- No method takes a company or user id.

**8. The fallback: `list_recent_events`**

- `list_recent_events {name?, since_cursor?, limit ≤ 50}` is read-only.
- It returns the same occurrences from the outbox (company-scoped) with a cursor, so Claude can see events today.

**9. Tests (prompt 6)**

- One company never receives another's events, by poll, webhook or the fallback.
- A duplicate queue message is ignored.
- Events from a rolled-back order are never sent.
- The threshold fires only once.
- A removed member's subscription ends.
- The URL checks refuse http, private IPs and redirects.

**Resources still to create (in prompt 4):** the queues `learn-mcp-step-15-events` and `learn-mcp-step-15-events-dlq`, migration 0016 on both branches, and a cron trigger in `wrangler.jsonc`. Nothing has been built yet.

## Prompt 3: the two events, defined (2026-12-08)

### What changed

- **New `src/events.ts`:** the definitions only. Nothing is emitted or delivered yet (that's prompt 4).
  - Every argument set and payload has one Zod schema. It gives the TypeScript type and the runtime check, and `events/list`'s JSON Schema is generated from it (`z.toJSONSchema`), so what a client is told can't drift from what the server checks. Both sides are strict, so unknown fields are refused.
  - `EVENT_DEFINITIONS` holds each event's name, a description written for the model (what happened, and which tool to call next), its arguments and its payload. `eventTypeDescriptors()` builds the `events/list` entries with `delivery: ["poll", "webhook"]`.
  - The comments explain each event, why payloads stay small, that payloads only ever grow (a breaking change gets a new name), and why push isn't offered.

| Event | Arguments | Payload | `eventId` |
| --- | --- | --- | --- |
| `order.created` | `min_total` (optional; a filter only narrows) | `order_id`, `order_date`, `total`, `currency`, `customer_name` | `order.created:<order_id>` |
| `sales.threshold_reached` | none (the target is the company's setting) | `month`, `threshold`, `total`, `currency` | `sales.threshold_reached:<month>:<threshold>` |

- **Two changes from the plan:**
  - `order.created`'s eventId is now built from the order number, not the outbox row's id. One order is then one event however often it's written or delivered, and the outbox insert can be idempotent.
  - The payload has `order_date` instead of `created_at`, because the occurrence's `timestamp` already says when it happened.
- **Outside text:** `customer_name` is the only free text. `cleanText` removes control characters and newlines and caps it at 120 characters, and its description says it is untrusted. That keeps it tidy; it doesn't make it safe, so the model must still treat it as data.
- **No personal data:** no email, address, phone, order lines, customer id or company id in any payload. No argument can name a company or a user.
- `parseArguments` and `matchesArguments` check a subscriber's arguments and apply the `min_total` filter. `EventOccurrence` is the `{eventId, name, timestamp, data, cursor}` shape that every delivery mode carries.

### Tests

**New `test/events.test.ts`: 9 of 9 passed.** It checks:
- the list, the delivery modes and that both schemas are strict
- that no personal-data field is in a payload
- that a name carrying an injected instruction becomes one tidy line of data
- the 120-character cap, and that bad payloads are refused
- that one real-world event gets one id
- that unknown arguments (such as `org_id`) are refused
- that `min_total` only narrows

`npm run typecheck` passes. The full suite was not run again: this prompt only added a file that nothing else imports yet.

## Prompt 4: emitting, the outbox and delivery (2026-12-08)

### Where subscriptions and threshold state live: the trade-off

| | Per user, in their `UserState` (step 11) | One Durable Object per company (`org:<orgId>`) |
| --- | --- | --- |
| Simple | Yes. The object, its owner check and its name already exist | A new class, with its own owner checks per member |
| Isolation | By naming: the object is `org:<orgId>:user:<userId>`, from the verified token, so one person's subscriptions can't be read by anyone else | All members' subscriptions in one place, so every method must check which member is asking |
| A company-wide event (`sales.threshold_reached`) | Must find every subscribed member: list the members, then ask each one's object | One call: the object already holds everyone's subscriptions |
| A removed member | Gets nothing: the consumer lists **current** members from D1 at delivery time, so removal works on the next event with no clean-up | Their subscriptions stay in the company object until someone removes them; forgetting that leaks events to an ex-member |
| Cost | One Durable Object call per member per batch | One call per batch, but one object every delivery for that company queues behind |

**I chose per user.** The member list I have to read anyway (it is the authority check at delivery time), and it is also the fan-out list, so the main cost of the per-user design comes almost free. Removal and demotion then work without any clean-up code, and the isolation comes from the name rather than from checks I could forget. The cost, one Durable Object call per member, is small for Stockroom's companies (a handful of people each). For a company with thousands of members I would move to a per-company object.

**Threshold state lives in Neon, not in a Durable Object.** The "already fired this month" state is the outbox row itself: `sales.threshold_reached:<month>:<threshold>` with `ON CONFLICT DO NOTHING`. It is written in the order's transaction, so it can't drift from the orders, and changing the target gives a new id, so a new target can fire once more in the same month.

### What changed

- **Migration `0016_events.sql`** (applied to `step-15-dev` and `step-15`, on both the shared and the dedicated database):
  - `company_settings.monthly_sales_target` (empty means the threshold event is off)
  - `event_outbox`: `org_id`, `org_seq` (the cursor), `event_id`, `name`, `data` (an object of at most 4 KB), `occurred_at`, `caused_by`, `request_id`, `claimed_until`, `published_at`, `attempts`. The key is `(org_id, org_seq)`, with `UNIQUE (org_id, event_id)`. Row-level security is enabled and forced. `stockroom_app` may only SELECT, INSERT and UPDATE the three bookkeeping columns, so it can never change or delete an event.
- **The cursor counts per company** (`org_seq` 1, 2, 3 … in each company). A global sequence would let one company guess another's order volume from the gaps. The company's existing order lock (`orders:<orgId>`) already serializes the writes, so picking the next number can't race.
- **Emitting:** `createOrder` (`src/sales.ts`) calls `writeOrderEvents` (`src/event-outbox.ts`) as its last step, in the same transaction. All three ways an order is made (`create_order`, `submit_draft`, a bulk import row) go through it, so there is one place to emit. It writes `order.created`, then adds up the month and writes `sales.threshold_reached` if the total has reached the target.
- **`update_company_settings`** takes `monthly_sales_target` (more than 0, or null to switch it off). `get_company_settings` shows it.
- **Publishing:**
  - After the commit, `create_order`, `submit_draft` and the import consumer send one message, `{envelope}` ("this company has new events"), to the new queue `learn-mcp-step-15-events` (DLQ `learn-mcp-step-15-events-dlq`, both created today). The send never throws: if it fails, the tool still answers and the sweep below finds the rows.
  - The consumer (`src/event-delivery.ts`) claims up to 25 unpublished rows with a 2-minute lease (`FOR UPDATE SKIP LOCKED`), delivers them, marks them published, and releases any that failed so the queue's retry tries them again.
  - The dead-letter consumer gives up on rows that failed 4 attempts (marks them published, so they stop retrying) and logs only the count.
- **The sweep:** a cron trigger at minute 17 of every hour (`17 * * * *`) lists the companies from D1 and, in each one's own tenant transaction, re-announces any rows left unpublished. It runs as the service identity `service:event-sweeper` and only announces; delivery still goes through the consumer's checks. I chose hourly rather than every minute (my plan) to save Neon compute hours: a lost queue send is rare, and the event is then only late, never lost.
- **Delivery:** for each current member (from D1), their `UserState` returns their matching webhook subscriptions, skipping any made before they (re)joined the company. Each delivery is recorded in a `deliveries` table in that object first, so a second copy of the same queue message sends nothing (`duplicates` in the log). The `webhook-id` is kept across retries, so the receiver can deduplicate too.
- **Webhooks** (`src/webhooks.ts`), checked in our own code at subscribe **and** before every delivery:
  - `https` only, port 443, no user name or password
  - no private, local, link-local, shared or reserved IP literal (IPv4 and IPv6), and no `localhost` or single-label names
  - the name is resolved over DNS-over-HTTPS and **every** address must be public
  - `redirect: "manual"`: a 3xx is a refusal, never followed
  - a 5-second timeout; the receiver's answer is never shown to a client or the model, only a category
  - Signed the Standard Webhooks way (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,…`) with the subscriber's own `whsec_` secret, plus `X-MCP-Subscription-Id`.
  - Before the first delivery to a URL, a verification challenge that the endpoint must echo back (remembered for a day per person and URL).
- **The methods** (`src/event-methods.ts`, registered in `src/server.ts`): `events/list`, `events/poll`, `events/subscribe` and `events/unsubscribe`, with the extension's error codes. `subscribe` counts against the caller's step 11 write rate limit, keeps at most 10 subscriptions per person, and grants a TTL of 1 minute to 24 hours.

### Changes from the plan, and what's left open

- The queue message carries only the envelope, not event ids: the consumer reads what is unpublished, so a message can't name another company's events.
- A removed member's subscriptions aren't sent a `terminated` notice; they simply receive nothing (D1 decides) and expire within 24 hours.
- **Event ids are unique within a company, not across companies.** Order numbers count per company, so two companies can both have `order.created:SO-1042`. One connection only ever sees one company's stream, so that is enough; the test checks isolation by content, not by id.
- **Webhook replay isn't offered:** a subscription starts from "now". A client that sends an older cursor gets `truncated: true` and can read the gap with `events/poll` (or `list_recent_events`, prompt 6).
- **DNS rebinding:** a Worker's `fetch` can't be pinned to the address we checked, so a name that changes its answer between the check and the connection isn't fully closed by our check. Cloudflare's outbound fetch can't reach private networks, which covers that gap.
- The owner role (`neondb_owner`) has `BYPASSRLS`, but nothing here uses it: the Worker connects as `stockroom_app`, and the tests only use the owner for setup and clean-up.

### Tests (2026-12-08)

**New `test/event-delivery.test.ts`: 14 tests.** They check:
- the URL checks: http, odd ports, user info, local names, private IPv4 and IPv6 (including `169.254.169.254`) are refused, a public name resolving to a private address is refused, and a redirect is refused, not followed
- that deliveries are signed
- that an order writes `order.created`, and a rolled-back order writes nothing
- that `sales.threshold_reached` fires once per month even when a second order passes the target
- that `create_order` through `/mcp` writes the event
- that `monthly_sales_target` is set and cleared with `update_company_settings`
- that `events/list` lists both types, and `events/poll` shows only the caller's company (a made-up cursor reads nothing and says `truncated`)
- that `events/subscribe` refuses an internal callback URL (`-32602`) and push (`-32026`)
- that delivery goes only to the event's own company, a second copy of the same queue message sends nothing, and a receiver that is down keeps the event for a retry

**`npm run typecheck` passes. Full suite: 36 files, 517 of 517 passed.**

## Prompt 5: from an event to a widget or a report task (2026-12-08)

### The idea

An event only says what happened. To lead the model somewhere useful, every event now comes with **next steps**: real tool calls on this server with their arguments filled in from the event. There are two kinds:
- **show:** read-only tools that have a widget (the orders table, the sales chart). The model may call them straight away.
- **offer:** work that starts something (the report task). The model asks first and calls it only after the user's yes. An event is outside input, so it never starts work by itself, which is the same human-in-the-loop rule as the rest of the bootcamp.

| Event | show (at once) | offer (after a yes) |
| --- | --- | --- |
| `order.created` | `list_orders` for the order's date (orders table). For a large sale (at or above `sales_threshold`), also `get_sales_summary` by customer for the month (chart) | none |
| `sales.threshold_reached` | `get_sales_summary` by month, from 1 January to the end of that month (chart) | `generate_sales_report` for that year (a task in Claude, `report_id` and `get_report_status` elsewhere) |

### What changed

- **New `src/event-actions.ts`:** `nextStepsFor(occurrence, largeSale)` builds those steps. `list_recent_events` (prompt 6) will return them with each event, as `next_steps`.
- **New shared skill `responding-to-events`** (`src/skills/responding-to-events/SKILL.md`, served through Skills over MCP like step 10's): what to do for each event, whichever way it arrived (a webhook, `events/poll` or `list_recent_events`). It covers treating the payload as data, grouping many orders from a bulk import, putting a threshold event first, and never creating orders, changing settings or approving reports because of an event.
- **The two event descriptions** in `events/list` now name the next tools and point to the skill, so a client that only reads the catalog still knows what to do.

### The example flow

What a Stockroom sales manager sees, in ChatGPT (webhook delivery) or in Claude (`list_recent_events`, prompt 6):

1. A rep records an order with `create_order`. It takes March past the company's `monthly_sales_target`.
2. The same transaction writes `order.created` and `sales.threshold_reached` to the outbox. The queue delivers them.
3. The model reads the threshold event first: "March reached its target: USD 12,480 against 12,000."
4. **show:** it calls `get_sales_summary {group_by: "month", from: "2026-01-01", to: "2026-03-31"}`, and the sales chart appears with March's bar.
5. **show:** for the order, `list_orders {from, to: the order's date}`, and the orders table appears with the new order on top.
6. **offer:** "Do you want me to start the 2026 sales report?" The manager says yes, so the model calls `generate_sales_report {year: 2026}`. In Claude it runs as a task; elsewhere the model follows the `report_id` with `get_report_status`. The finished report waits for an admin's `approve_report`.

### Tests

- **New `test/event-flow.test.ts`:** runs the flow above for real through `/mcp`:
  - a target, then an order that passes it
  - both events in the outbox
  - every next step names a listed tool
  - every show step's tool has a `ui://` widget and answers
  - the report starts only behind the `userSaidYes` branch and returns a `report_id`
  - plus offline tests of `nextStepsFor`
- `test/skills.test.ts` and the cross-tenant `tests/tenancy/skills.test.ts` now expect the third shared skill. The tenancy test failed in the first full run because it still listed two shared skills; after the fix it passes (5 of 5).

**`npm run typecheck` passes. Full suite: 37 files, 519 of 520 passed in the first run. The one failure was the tenancy skills list above, fixed and re-run on its own.**

## Prompt 6: the fallback, the tests, the deploy and how to trigger each event (2026-12-08)

### `list_recent_events` (the fallback)

- **New `src/event-tools.ts`**, registered in `src/server.ts`: `list_recent_events {name?, since_cursor?, limit 1 to 50, default 10}`. It is read-only (`readOnlyHint: true`).
- **Without `since_cursor`:** the company's newest events, oldest first, plus a `cursor`. **With it:** only the events after it (`has_more` says if a page is full).
- **A cursor beyond the company's own events** (made up, or another company's number) reads nothing and answers `reset: true`.
- Each event carries `next_steps` from prompt 5. Large sales use the company's `sales_threshold`.
- **The text answer** repeats the events, their next steps and the cursor, because Claude may show the model only the text. It also says the event data is untrusted.
- This is how Claude sees events today, since it has no Events support.

### The tests

- **One company never receives another's events.** The new cross-tenant file `tests/tenancy/events.test.ts` uses Alice (shared database) and Bob (his own dedicated database), each with a real order made through `create_order`:
  - `list_recent_events` and `events/poll` show each company only its own events. No marker of the other company appears anywhere in the answer.
  - A cursor beyond a company's own events reads nothing, by either fallback.
  - Both admins subscribe a webhook to the same URL. Bob's events are delivered only to Bob's subscription, and no request carries any of Alice's markers.
- **A duplicate delivery is ignored.** In that same test, the second `deliverEvents` of the same events sends nothing and counts them as `duplicates`, on the dedicated database too. Ana and Ben's test in `test/event-delivery.test.ts` checks the same on the shared database.
- **`list_recent_events` itself:** a new test in `test/event-delivery.test.ts` checks the newest events with next steps, the cursor in the text, then "nothing new", then only the newer order.
- **The tool lists:** `test/tools.test.ts`, `test/tenant-matrix.test.ts` and `tests/tenancy/data.test.ts` now include `list_recent_events`. The cross-tenant data suite calls it from each company and finds none of the other's markers.
- **`tests/tenancy/fixture.ts`** now also cleans `event_outbox`.
- **Results:** typecheck passes. The full suite ran with 522 of 525 passing; the 3 failures were the three tool lists above, which didn't yet name the new tool. After adding it, those three files passed (63 of 63), and the new cross-tenant events file passed (4 of 4).

### The deploy

- **Migration 0016** was already on the production branch `step-15` (prompt 4), in both `neondb` and `tenant_dedicated_1`.
- **`npm run deploy`:** built the 4 widgets and deployed `learn-mcp-step-15`, **version `a137dcdf`**:
  - the `17 * * * *` cron
  - the `learn-mcp-step-15-events` producer and consumer, and the events DLQ consumer
  - the import queues and the Workflow `learn-mcp-step-15-generate-sales-report`
- **Secret:** a new random `BETTER_AUTH_SECRET`, piped straight into `wrangler secret put` without being printed. It is not the local one, and it is the only secret.
- **The checks:**
  - `POST /mcp` without a token: **401**.
  - The protected-resource metadata: 200, naming `/api/auth`.
  - `/.well-known/oauth-authorization-server/api/auth`: 200.

### How to trigger each event and confirm it arrived

**Setup (like step 14):**
1. Add the connector `step-15-events` with the live URL: in claude.ai as Bob, and in ChatGPT Plugins as Alice. Each person signs up afresh, because step 15 has its own D1.
2. Find the company ids:
   `npx wrangler d1 execute AUTH_DB --remote --command "SELECT id, name FROM organization"`
3. Copy the demo data into each company **on production**:
   `node --env-file=.dev.vars.step-15 scripts/seed.ts <company id>`

**To watch the events arrive,** in a terminal in `step-15-events`, run `npx wrangler tail learn-mcp-step-15`. Each delivery prints `events: delivered` with `events`, `sent`, `duplicates` and `failed` counts only, never the data. Or, in the Neon SQL Editor on branch `step-15`:
`SELECT org_seq, name, event_id, published_at, attempts FROM event_outbox ORDER BY occurred_at DESC LIMIT 10;`

Each prompt names **step-15-events**, so no older connector answers.

| # | Client | What | Prompt | Expected |
| --- | --- | --- | --- | --- |
| E1 | Claude | order.created | "Using step-15-events, order 2 Desk lamps for sara.malik@example.com." | `create_order` saves the order. The tail shows `events: delivered` with `events: 1` (`sent: 0`, since Claude has no webhook). The outbox row has `published_at` set |
| E2 | Claude | See it | "Using step-15-events, what happened recently?" | `list_recent_events` shows the `order.created` with its next steps. Following the responding-to-events skill, the model calls `list_orders` for today, and the **orders table** shows the new order |
| E3 | Claude | sales.threshold_reached | "Set our monthly sales target to 100." then "Order 1 Desk lamp for sara.malik@example.com." | `update_company_settings` sets `monthly_sales_target`. The order takes this month past 100, so the outbox gets **both** `order.created` and `sales.threshold_reached:<this month>:100` |
| E4 | Claude | See it, then the report | "Any new events?" | `list_recent_events` shows the threshold event first. The model shows the **sales chart** (`get_sales_summary` by month), then **asks** "Start the <year> sales report?" Only after "yes" does it call `generate_sales_report` (a task in claude.ai) |
| E5 | Claude | Only once | Order one more lamp, then "Any new events?" | Only a new `order.created`. No second threshold event this month |
| E6 | ChatGPT | Webhook | As Alice, set a target and make an order the same way | If ChatGPT subscribes (`events/subscribe`), the tail shows `events/subscribe`, then `events: delivered` with `sent: 1` or more, and ChatGPT reacts to the event. If it doesn't subscribe, `list_recent_events` works there too |
| E7 | Both | Isolation | Alice: "Using step-15-events, list recent events." | Only Alice's company's events: none of Bob's orders, customer names or totals |

**Screenshots:** `claude.png` (E2 to E4: the table, the chart and the report offer) and `chatgpt.png` (E6 or E7).

### Still open

- **The test plan above:** you sign in, run it and take the screenshots. Not done yet.
- **The commit and the `step-15-done` tag:** yours to do.
- **Before the tag:** the Reflection lines, and the milestone defence video. Step 15 is a milestone step, as are steps 4, 8, 10, 18 and 21.

### Test plan results in Claude (2026-12-08)

Setup:
- Connector `step-15-events` added in claude.ai, with the OAuth client "Claude's OAuth client (CIMD)".
- You signed up as Bob, which created "Bob's company".
- The demo data was copied in on production: `node --env-file=.dev.vars.step-15 scripts/seed.ts <company id>` added 167 orders.
- `npx wrangler tail learn-mcp-step-15` ran during the test.

| # | Result |
| --- | --- |
| E1 | **Passed.** "Order 2 Desk lamps" → `create_order` saved **SO-1168** (64 USD), and the outbox got `order.created:SO-1168`. The queue was briefly busy (`Queue is overloaded (10250)`), so the event waited safely in the outbox. The next announcement published it (`events: 2`), exactly as the outbox design intends |
| E3 | **Passed.** "Set our monthly sales target to 100, then order 1 Desk lamp" → `update_company_settings` and **SO-1169** (32 USD). The month was at 96, so no threshold event yet, which is correct. The next lamp (**SO-1170**) took December to 128, and the outbox got `order.created:SO-1170` **and** `sales.threshold_reached:2026-12:100`. Both were published (tail: `events: delivered`, `events: 2`, `sent: 0`, `failed: 0`; there's no webhook in Claude) |
| E4 | **Passed.** Right after SO-1170, Claude said the target was passed and **asked** "Do you want me to generate the 2026 sales report?" without starting it. Asked to follow the `responding-to-events` skill, it **loaded the skill** and showed the **sales chart** (`get_sales_summary`) and the **orders table** (`list_orders`) as widgets, then asked again before starting the report |
| E2/E5 | **Passed.** "Any new events?" → `list_recent_events` returned 4 events: three orders and **one** threshold event. Claude listed them and said nothing new had happened since its last update |

Outbox on production after the test (`org_seq`, name, published):
- 1 `order.created:SO-1168` ✓
- 2 `order.created:SO-1169` ✓
- 3 `order.created:SO-1170` ✓
- 4 `sales.threshold_reached:2026-12:100` ✓

Every row was published with `attempts` = 1.

**The outbox in action:** the order and its event committed together, and a busy queue lost nothing, because the next announcement carried the waiting row as well.

### Test plan results in ChatGPT (2026-12-08)

- **Setup:** `step-15-events` was added in ChatGPT Plugins (**Add → Add custom MCP server**, OAuth). You ticked the risk box and clicked Create. ChatGPT reused Bob's session on our server, so it was connected **as Bob**, to the same company as the Claude test.
- **E6, passed.** "Call create_order for 1 Desk lamp for sara.malik@example.com":
  - ChatGPT first checked the company's large-sale threshold, as the tool's description asks. After the go-ahead, it called `create_order` and saved **SO-1171** (32 USD).
  - The outbox got `order.created:SO-1171`, and the queue published it (tail: `events: delivered`, `events: 1`).
- **E6, following the event.** "Call list_recent_events and follow the next steps":
  - ChatGPT listed the events and showed the **orders table** (`list_orders`, now 4 orders) and the **sales chart** (`get_sales_summary`, 160 USD, target 100).
  - It **asked before** starting the 2026 report: "Your approval required".
- **How the events reached ChatGPT:** through `list_recent_events`. ChatGPT didn't open a webhook subscription in this test, and the poll and fallback path delivered every event.
- **E7 (isolation)** is covered by the automated cross-tenant tests: `tests/tenancy/events.test.ts`, and the `list_recent_events` attempts in `tests/tenancy/data.test.ts`. They use two companies on two databases, and both pass.

**Client support, as tested:**
- **Claude:** no Events extension yet. Events reach the model through `list_recent_events`, with widgets and the skill.
- **ChatGPT:** the matrix lists webhook Events. In this test it used `list_recent_events`, with widgets.

**Screenshots:**
- `claude.png`: the skill loaded, the chart, the orders table and the report offer.
- `chatgpt.png`: order SO-1171 saved with `create_order`, the orders table, the chart and the report approval.

## Reflection

**What I learned**

- Transactional Outbox: Orders and events are saved in one transaction, preventing lost events during rollbacks or queue failures.
- Events Extension: Learned the differences between polling, webhooks, and push, and why polling and webhooks were chosen for a stateless Worker.
- Webhook Security: Validating HTTPS, blocking private IPs and redirects, and handling duplicate deliveries.
- Fallback Tools: Using `list_recent_events` and `next_steps` when Claude does not support Events.

**What was difficult and how I solved it**

- Subscription Storage: Chose per-user `UserState` because of the D1 member list.
- False Success Response: ChatGPT claimed an order was created, but I checked the database, reran the test, and verified that `create_order` actually executed.
- Order Numbers: Company-specific order numbers could overlap, so I updated the test to verify event data instead of IDs.
- Widget Screenshots: Fixed grey screenshots by bringing the window to the foreground.

**What I will learn next**

- Implementing push delivery (`events/stream`) through a Durable Object.
- Verifying Standard Webhook signatures on the receiver side.
- Step 16 security hardening: threat modeling, elicitation confirmation, and prompt injection protection.
- Reading the documentation to understand when ChatGPT subscribes to webhooks.

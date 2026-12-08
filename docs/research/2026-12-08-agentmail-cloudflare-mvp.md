# AgentMail and Cloudflare-native MVP research

Date: 2026-12-08

## Executive summary

AgentMail is not a conventional transactional email API. Its center of gravity is the **inbox**: agents get many programmatic email identities, inbound mail is stored and threaded, and agents consume events through webhooks, polling webhooks, or WebSockets. The current public OpenAPI document exposes 227 operations across inboxes, messages, threads, drafts, domains, API keys, pods, webhooks, files, calendars, credentials, metrics, forwarding, lists, and agent onboarding.[^openapi]

A Cloudflare-native MVP is feasible, but only if scope is ruthlessly narrowed. Cloudflare already provides the hard email primitives:

- inbound email to Workers through Email Routing and `email()` handlers;[^cf-email-handler]
- catch-all apex-domain routing to a Worker through Wrangler `addresses` or the catch-all API;[^cf-wrangler-addresses]
- outbound sending through the `send_email` binding;[^cf-send-api]
- object storage through R2, relational storage through D1 or Durable Object SQLite, asynchronous processing through Queues, and WebSocket fanout through Durable Objects.

The main product work is therefore not SMTP plumbing. It is the **email control plane and data plane**: inbox provisioning, idempotent API design, MIME parsing and normalization, threading, labels, stored raw messages, attachment addressing, reply extraction, event creation, webhook delivery, API authentication, and operational safeguards.

The largest platform constraints are:

1. **Workers Paid is required for unrestricted outbound recipients.** On Workers Free, Email Sending can send only to verified destination addresses; Workers Paid with an onboarded sending domain can send to any recipient.[^cf-limits]
2. **Cloudflare Email Service is transactional-only**, so cold outreach/marketing use cases must be explicitly out of scope.[^cf-faq]
3. **Apex catch-all routing is powerful but apex-only.** Subdomain routing supports literal rules; catch-all rules are only available for the apex domain.[^cf-subdomains]
4. **Inbound messages are capped at 25 MiB** and outbound messages are also capped at 25 MiB including attachments.[^cf-limits]
5. **Email event subscriptions are scoped per sending domain** and use Queues. They cover outbound lifecycle events such as delivered, deferred, bounced, failed, rejected, and complained.[^cf-events]

## What AgentMail actually sells

### Product positioning

AgentMail describes itself as an email provider built for AI agents. Its own comparison is direct: transactional email providers are built around the send call, while AgentMail is built around the inbox and two-way conversations in that inbox.[^am-what]

The capability surface advertised in its documentation includes:[^am-what]

- inboxes on demand, including shared-domain inboxes and custom domains;
- two-way conversations with stored inbound mail and threading;
- reply extraction that strips quoted history and boilerplate;
- webhooks, polling webhooks, and WebSockets;
- full-text search over messages and threads;
- scoped API keys, allow/block lists, drafts, scheduled sending, and pods;
- Agent Armor prompt-injection screening;
- AgentID and agent sign-up;
- IMAP/SMTP, SDKs, CLI, and hosted MCP server.

### Public API surface

The current OpenAPI specification at `https://docs.agentmail.to/openapi.json` contains 227 operations.[^openapi] Important resource families:

| Family | Representative operations |
| --- | --- |
| Inboxes | create, list, search, get, update, delete, authorize |
| Messages | list, search, get, update, delete, batch get/update, raw, send, reply, reply-all, forward, attachments |
| Threads | list/search/get/update/delete per inbox, per pod, and organization-wide |
| Drafts | create/list/get/update/delete/send, attachments, scheduled send |
| Webhooks | CRUD plus headers, organization/pod/inbox scopes, polling webhooks |
| Domains | create/list/get/update/delete, verify, zone file, setup link |
| API keys | organization, pod, and inbox scoped keys |
| Pods | multi-tenant container CRUD and pod-scoped resources |
| Lists | inbound/outbound allow/block lists at org/pod/inbox levels |
| Metrics | events, usage, rates at org/pod/inbox levels |
| Files | upload/complete/get/list/delete files |
| Agent onboarding | sign-up, attach human, verify |
| Higher-end features | calendar, credentials/passkeys, apps, forwarding, Agent Armor |

### Core data model

Important schema facts from the OpenAPI document:[^openapi]

- `Inbox` requires `pod_id`, `inbox_id`, `email`, `updated_at`, and `created_at`; optional fields include display name, client ID, status, deactivation time, signature, and metadata.
- AgentMail inbox IDs are email addresses. Message IDs are RFC 822 message IDs in angle brackets.[^llms]
- `Message` includes inbox/thread/message IDs, labels, timestamp, from/reply-to/to/cc/bcc, subject, preview, text/html, extracted text/html, attachments, threading headers, authentication results, size, and timestamps.
- `Thread` is an automatically-created conversation container. It includes labels, timestamps, senders, recipients, subject, preview, attachments, last message ID, message count, size, and paginated messages.
- `Draft` supports labels, recipients, bodies, attachments, reply/forward derivation, references, `send_status`, and `send_at`.
- `Webhook` includes URL, event types, optional pod/inbox scoping, secret, enabled flag, client ID, and timestamps.
- `Domain` includes verification status, feedback/inbound/subdomain/tracking settings, DNS records, and timestamps.
- `Pod` is a multi-tenant isolation container with a name and optional client ID.

### Threading and extraction

AgentMail creates threads automatically: a non-reply sent message starts a thread; later replies are added to the same conversation. Threads can be listed per inbox or across an organization, which AgentMail positions for supervisor agents, analytics, and multi-agent workflows.[^am-threads]

Reply extraction is a major differentiator. AgentMail computes `extracted_text` and `extracted_html` for stored messages. Extraction removes quoted history, "On ... wrote" lines in multiple languages, pasted header blocks, original-message dividers, client quote markup, mobile-mail boilerplate, unsubscribe footers, view-in-browser links, confidentiality notices, and legal disclaimers. It keeps the sender's own signature and preserves bounces and inline replies in specific ways.[^am-extraction]

### Events

AgentMail event types in the current spec include:[^openapi]

- `message.received`, plus spam/blocked/unauthenticated variants;
- `message.security.completed`, `message.security.review`, `message.security.override`;
- `message.sent`, `message.delivered`, `message.bounced`, `message.complained`, `message.rejected`, `message.opened`;
- `domain.verified`;
- calendar lifecycle and response events.

Webhooks are at-least-once, can duplicate, are not guaranteed ordered, and should be deduplicated by event ID. AgentMail explicitly recommends API catch-up after downtime rather than relying only on redelivery.[^am-webhooks]

WebSockets exist to avoid public webhook endpoints and are positioned as firewall/NAT-friendly real-time delivery.[^am-websockets]

### Pricing pressure

AgentMail's current published pricing:[^am-pricing]

- Free: 3 inboxes, 1 custom domain, 3,000 emails/month, 100/day, 3 GB storage;
- Developer: $20/month, 10 inboxes, 10,000 emails/month, 10 GB storage;
- Startup: $200/month, 150 inboxes, 150 custom domains, 15,000 emails/day;
- Enterprise: custom.

Cloudflare Email Service pricing is materially different: inbound Email Routing is unlimited; outbound on Workers Paid includes 3,000 emails/month and then costs $0.35 per 1,000 emails, with Workers usage billed separately.[^cf-pricing] This creates a credible cost/self-hosting wedge, but only for users already comfortable operating Cloudflare infrastructure.

## Cloudflare primitive fit

### Inbound email

Cloudflare Email Routing invokes a Worker's `email(message, env, ctx)` handler. The message exposes envelope `from` and `to`, headers, a single-use raw MIME stream, size, and actions to forward, reply, or reject.[^cf-email-handler]

Important implementation facts:

- `message.raw` is single-use; buffer once before parsing or storing.
- Cloudflare prepends `Authentication-Results`, but the docs warn not to trust `message.headers.get("authentication-results")` for authentication decisions because repeated fields are joined. The first field in the raw message must be parsed and the `authserv-id` checked.[^cf-email-handler]
- `postal-mime` is the documented parsing approach.[^cf-email-handler]
- Handlers must be idempotent because sender retries can invoke the handler again. Cloudflare explicitly warns production handlers to be safe to retry.[^cf-storage-example]
- If a handler returns without consuming, forwarding, or rejecting, the email is dropped.[^skill-routing]

Wrangler now supports top-level `addresses`, including literal recipient addresses and `*@domain` catch-alls for apex domains; deployment reconciles the managed routing rules.[^cf-wrangler-addresses]

### Outbound email

The `send_email` Workers binding exposes `env.EMAIL.send()` with structured builders for recipients, sender, subject, text/html, reply-to, attachments, and custom headers. It returns a `messageId`.[^cf-send-api]

Relevant constraints:[^cf-send-api][^cf-limits]

- maximum 50 combined recipients across to/cc/bcc;
- maximum 32 attachments;
- maximum total message size 25 MiB;
- sender domain must be onboarded to Email Service;
- sender addresses can be restricted by binding, but an unrestricted binding can send from addresses on the onboarded domain;
- custom headers are allowlisted/validated;
- free plans can only send to verified destination addresses, while paid plans with an onboarded domain can send to arbitrary recipients.

Cloudflare automatically configures sending DNS records on `cf-bounce.<domain>` plus DKIM and DMARC records when onboarding a sending domain. Routing uses separate root-domain MX/SPF/DKIM records.[^cf-domains]

### Delivery events

Cloudflare Email Sending can publish lifecycle events into Queues through event subscriptions. Events are scoped to one sending domain and include delivered, deferred, bounced, failed, rejected, and complained payloads with message ID, sender, recipient, subject, terminal state, SMTP data, and bounce/complaint details.[^cf-events]

This maps well to a subset of AgentMail-style delivery events, but exact delivery semantics need verification in a live Cloudflare account before promising compatibility.

### Storage choices

#### D1

D1 is a good default control-plane store because it is relational, cheap at low scale, and easy to inspect. Current limits include 10 GB per database on Workers Paid, unlimited rows subject to storage, 2 MB maximum row size, and 50 MB maximum query result size.[^cf-d1-limits]

D1 fits organizations, API keys, inboxes, threads, message metadata, labels, webhook endpoints, webhook deliveries, and indexes. Raw MIME and large bodies do not fit well and belong in R2.

#### Durable Object SQLite

SQLite-backed Durable Objects provide strongly consistent per-object state and up to 10 GB per object on paid plans.[^cf-do-limits] A per-inbox object is attractive for mailbox-local ordering, idempotency, threading, and WebSocket fanout. The cost is operational complexity: org-wide search/listing requires either duplication into D1 or querying many objects, and migrations across thousands of objects are harder than one D1 migration.

#### R2

Cloudflare's own email storage example recommends R2 for production raw email bodies and attachments because R2 stores binary streams without JSON overhead and supports objects larger than the 25 MiB KV limit.[^cf-storage-example]

#### Queues

Queues are the natural backbone for inbound processing, event fanout, webhook delivery retries, and Cloudflare Email Sending event subscriptions. Cloudflare's examples use the email handler to store minimal state and enqueue heavier processing asynchronously.[^cf-storage-example]

## Recommended MVP wedge

A strong MVP should **not** attempt feature parity. It should prove the core loop:

1. create an inbox;
2. receive mail at that inbox through a catch-all;
3. parse and store the message;
4. thread it;
5. emit a real-time or webhook event;
6. list/get the message and thread through an API;
7. send a reply with correct `In-Reply-To`/`References` headers;
8. store outbound messages and update delivery status when lifecycle events arrive.

Recommended MVP resource set:

- Organization (initially implied/single organization per deployment or per API token)
- API Key
- Inbox
- Message
- Thread
- Attachment
- Event
- Webhook Endpoint
- Webhook Delivery

Recommended MVP endpoint set:

- `POST /v0/inboxes`, `GET /v0/inboxes`, `GET /v0/inboxes/{inbox_id}`
- `POST /v0/inboxes/{inbox_id}/messages/send`
- `GET /v0/inboxes/{inbox_id}/messages`, `GET /v0/inboxes/{inbox_id}/messages/{message_id}`, `GET /raw`
- `POST /v0/inboxes/{inbox_id}/messages/{message_id}/reply`
- `GET /v0/inboxes/{inbox_id}/threads`, `GET /v0/inboxes/{inbox_id}/threads/{thread_id}`
- `GET /v0/inboxes/{inbox_id}/messages/{message_id}/attachments/{attachment_id}`
- webhook endpoint CRUD
- optionally `GET /v0/events` as a catch-up feed

Deliberately defer:

- pods and org-wide multi-tenant isolation;
- custom domain automation beyond one deployment domain;
- full-text search;
- drafts and scheduled sending;
- IMAP/SMTP;
- calendars, credentials/passkeys, apps, AgentID;
- Agent Armor prompt-injection detection;
- open tracking;
- console UI;
- SDKs beyond a thin TypeScript client generated or handwritten after the API stabilizes.

## Architecture options

### Option A: D1-centered control plane (recommended for MVP)

- Worker HTTP API for control plane and sending.
- Email Routing catch-all invokes the same or a dedicated Worker.
- D1 stores normalized metadata and indexes.
- R2 stores raw MIME and attachments.
- Queues process inbound messages, event fanout, webhook delivery, and outbound lifecycle events.
- Durable Objects only for WebSocket fanout if realtime is in MVP.

Pros: simple mental model, easiest org-wide queries, lowest operational complexity, easiest local testing. Cons: inbox-level ordering/idempotency needs careful transactional design; D1 write contention possible at high volume.

### Option B: Durable Object per inbox

- Each inbox gets a SQLite-backed DO.
- DO owns ingest ordering, thread derivation, labels, and WebSocket connections.
- D1 or another DO index stores global inbox directory/API keys.

Pros: excellent per-inbox consistency and natural realtime fanout. Cons: org-wide search/thread listing becomes fan-out or duplicated indexing; migrations and operational inspection are more complex; harder MVP.

### Option C: hybrid

- D1 remains system of record for queryable metadata.
- DO per inbox only as a realtime/indexing coordinator.

Pros: pragmatic long-term architecture. Cons: more moving pieces than necessary for first proof.

## Critical risks and open questions

1. **Cloudflare event subscription semantics.** The docs describe Email Sending events in detail, but one sentence is ambiguous about whether they apply to all sends or only sends to verified destination addresses. This must be verified empirically before delivery events are promised.[^cf-events]
2. **Custom domains.** Cloudflare requires domains to use Cloudflare DNS and be onboarded in the same Cloudflare account. That is very different from AgentMail's model of returning DNS records for any customer domain. Multi-customer custom domains may be a poor fit unless users deploy openagentmail themselves or delegate zones/subdomains.
3. **Catch-all topology.** Catch-all routing is apex-only. If inboxes use `agent@agents.example.com`, `agents.example.com` is technically a subdomain but can still be the apex of a zone only if delegated as its own zone; otherwise catch-all support is uncertain/unsupported. MVP should use the apex of a dedicated domain or validate the exact subdomain behavior early.
4. **Identity/reputation.** A shared deployment domain means shared reputation. Abuse controls, rate limits, suppression handling, and tenant isolation are product requirements, not nice-to-haves.
5. **Threading correctness.** RFC threading headers are necessary but insufficient because some clients omit or mangle them. A useful MVP can implement References/In-Reply-To plus subject/recipient heuristics, but exact behavior must be documented.
6. **Reply extraction is hard to match.** A naive extractor can cover common plain-text quoting, but AgentMail's multilingual and HTML-aware extraction is a meaningful differentiator. Consider an incremental implementation.
7. **API compatibility/legal surface.** Cloning resource names and wire shapes may aid migration, but copying documentation, branding, or proprietary implementation is not acceptable. "AgentMail-compatible subset" should mean clean-room implementation based on public API behavior, with no affiliation claim.
8. **Name collision.** `openagentmail` is descriptive but potentially confusingly close to AgentMail. Trademark/brand risk should be consciously accepted or avoided before public launch.

## MVP acceptance criteria

A credible demo should pass these tests locally and/or in a live Cloudflare account:

- Create two inboxes through the API.
- Inject a raw RFC 5322 message into local `wrangler dev` using `/cdn-cgi/local/email`.
- See one `message.received` event exactly once despite retried ingestion of the same Message-ID/envelope tuple.
- Fetch parsed text/html, raw MIME, and attachment bytes through the API.
- Send a new outbound message and see it persisted as `sent` with a provider message ID.
- Reply to an inbound message and verify generated `In-Reply-To` and `References` headers.
- Fetch the thread and see inbound/outbound messages ordered correctly.
- Register a webhook and receive a signed `message.received` event.
- Reconcile at least one outbound lifecycle event from a Queue into message state.

## Sources

[^openapi]: AgentMail OpenAPI 3.1 specification, downloaded from <https://docs.agentmail.to/openapi.json> on 2026-12-08.
[^llms]: AgentMail LLM-oriented API summary, <https://www.agentmail.to/llms-full.txt>.
[^am-what]: AgentMail, "What is AgentMail and how is it different?", <https://docs.agentmail.to/knowledge-base/what-is-agentmail>.
[^am-threads]: AgentMail, "Threads", <https://docs.agentmail.to/threads>.
[^am-extraction]: AgentMail, "Reply & Attachment Extraction", <https://docs.agentmail.to/reply-extraction>.
[^am-webhooks]: AgentMail, "Webhooks Overview", <https://docs.agentmail.to/webhooks-overview>.
[^am-websockets]: AgentMail, "WebSockets", <https://docs.agentmail.to/websockets>.
[^am-pricing]: AgentMail pricing, <https://www.agentmail.to/pricing.md>.
[^cf-email-handler]: Cloudflare Email Service, "Workers API", <https://developers.cloudflare.com/email-service/api/route-emails/email-handler/>.
[^cf-wrangler-addresses]: Cloudflare Workers Wrangler configuration, `addresses` documentation, <https://developers.cloudflare.com/workers/wrangler/configuration/> and Cloudflare changelog "Manage Email Routing rules with Wrangler", <https://developers.cloudflare.com/changelog/post/2026-09-04-email-routing-rules-wrangler/>.
[^cf-send-api]: Cloudflare Email Service, "Email Sending Workers API", <https://developers.cloudflare.com/email-service/api/send-emails/workers-api/>.
[^cf-limits]: Cloudflare Email Service, "Limits", <https://developers.cloudflare.com/email-service/platform/limits/>.
[^cf-pricing]: Cloudflare Email Service, "Pricing", <https://developers.cloudflare.com/email-service/platform/pricing/>.
[^cf-faq]: Cloudflare Email Service, "FAQ", <https://developers.cloudflare.com/email-service/reference/faq/>.
[^cf-events]: Cloudflare Email Service, "Event subscriptions", <https://developers.cloudflare.com/email-service/reference/event-subscriptions/>.
[^cf-domains]: Cloudflare Email Service, "Domain configuration", <https://developers.cloudflare.com/email-service/configuration/domains/>.
[^cf-subdomains]: Cloudflare Email Service, "Configure subdomains", <https://developers.cloudflare.com/email-service/configuration/subdomains/>.
[^cf-storage-example]: Cloudflare Email Service, "Email storage and processing", <https://developers.cloudflare.com/email-service/examples/email-routing/email-storage/>.
[^cf-d1-limits]: Cloudflare D1, "Limits", <https://developers.cloudflare.com/d1/platform/limits/>.
[^cf-do-limits]: Cloudflare Durable Objects, "Limits", <https://developers.cloudflare.com/durable-objects/platform/limits/>.
[^skill-routing]: Local Cloudflare Email Service skill reference, `references/routing.md`, summarizing Cloudflare Email Routing behavior.

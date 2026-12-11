# OpenAgentMail

Cloudflare-native programmable email inboxes for AI agents.

Source-available under the Elastic License 2.0. Not open source.

## Features

- Create and manage API-key-authenticated inboxes
- Receive email through Cloudflare Email Routing
- Send and reply through Cloudflare Email Service
- List messages and threads
- Download raw messages and attachments through signed URLs
- Emit events and signed webhooks
- AgentMail-shaped `/v0` API subset

## Architecture

- Cloudflare Worker: HTTP API and email handlers
- `ControlPlane` Durable Object: organizations, inboxes, API keys, events, webhooks
- `Mailbox` Durable Objects: per-inbox messages, threads, and attachments
- R2: raw MIME messages and attachment bytes
- Queues: event, webhook, and outbound delivery processing

## Develop

```sh
npm install
cp .dev.vars.example .dev.vars
npm run dev
```

Use long random values for the secrets in `.dev.vars`.

Verify:

```sh
npm test
npm run typecheck
```

## Deploy

```sh
cp wrangler.jsonc wrangler.local.jsonc
```

Edit `wrangler.local.jsonc` for your Cloudflare account, domain, public URL, and fallback address. Create the referenced R2 bucket and queues, upload `ROOT_API_KEY` and `INTERNAL_SIGNING_SECRET` as secrets, then run:

```sh
npm run deploy:local
```

Configure Email Routing to send matching mail to the Worker and enable Cloudflare Email Service for the domain.

## AgentMail SDK

The supported API subset works with the official AgentMail TypeScript SDK by changing `baseUrl`.

```sh
ROOT_API_KEY=... npm run smoke:sdk
```

Add `-- --live-send` to include real send and reply checks.

## Current limits

- Single organization per deployment
- Single deployment domain
- No Pods, drafts, search, scheduled send, IMAP/SMTP, console, or custom customer domains
- URL-backed attachments are not supported
- Cloudflare Free plans restrict outbound recipients to verified addresses

## License

Elastic License 2.0. See [LICENSE](LICENSE).

# OpenAgentMail

Cloudflare-native programmable email inboxes for AI agents.

## Features

- API-key-authenticated inboxes
- Inbound email through Cloudflare Email Routing
- Outbound email and replies through Cloudflare Email Service
- Message and thread APIs
- Signed raw-message and attachment downloads
- Events and signed webhooks
- Remote MCP endpoint
- AgentMail-compatible `/v0` API subset

## Deploy

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ralphilius/openagentmail)

The button deploys the Worker and supported resources. During setup, review variables and provide secrets. Afterward, configure Email Routing and enable Email Service.

Manual deployment:

```sh
cp wrangler.jsonc wrangler.local.jsonc
```

Edit `wrangler.local.jsonc`, then run:

```sh
npm run deploy:local
```

## Develop

```sh
npm install
cp .dev.vars.example .dev.vars
npm run dev
```

Use long random values in `.dev.vars`.

Verify:

```sh
npm test
npm run typecheck
```

## MCP

The Worker exposes a bearer-authenticated Streamable HTTP endpoint at `/mcp`.

Tools cover inboxes, messages, threads, replies, and events.

```sh
claude mcp add --transport http openagentmail https://your-worker.workers.dev/mcp \
  --header "Authorization: Bearer <api-key>"
```

## AgentMail compatibility

OpenAgentMail implements an independent AgentMail-compatible subset. The official TypeScript SDK works with supported endpoints by changing `baseUrl`.

```sh
ROOT_API_KEY=... npm run smoke:sdk
```

Add `-- --live-send` for real send and reply checks.

## Current limits

- Single organization and deployment domain
- No Pods, drafts, search, scheduled send, IMAP/SMTP, console, or custom customer domains
- No URL-backed attachments
- Cloudflare Free plans restrict outbound recipients to verified addresses

## License

Elastic License 2.0. See [LICENSE](LICENSE).

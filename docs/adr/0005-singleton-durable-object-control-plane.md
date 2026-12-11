# Use a singleton SQLite Durable Object for the control plane

OpenAgentMail replaces the D1 control plane with a singleton SQLite-backed Durable Object named `ControlPlane`. Per-Inbox Durable Objects still own mailbox-local state, R2 stores raw MIME and attachment bytes, and Queues carry asynchronous event, webhook, and delivery work.

The original design used D1 for organization-level resources. The initial production Cloudflare account was already at its D1 database limit, and deleting unrelated databases was not acceptable. SQLite-backed Durable Objects are available on the Workers Free plan, so moving the small control plane into one strongly consistent object removes the extra database dependency without changing the public API.

The `ControlPlane` object stores organizations, API keys, inboxes, webhooks, events, webhook deliveries, and outbound provider-message correlation rows. It is deliberately singleton-scoped because these are global lookup resources. It exposes a narrow query RPC used by a small D1-like client facade in the Worker. This facade is an implementation convenience, not a general-purpose database abstraction.

## Consequences

ADR 0003 is superseded for control-plane storage and remains valid for per-Inbox mailbox state. Control-plane writes are serialized and strongly consistent, but all global control-plane traffic now shares one object. That is acceptable for the single-Organization MVP; a future multi-tenant or high-scale product may need D1, Postgres, or sharded control-plane objects. The public API does not expose this storage choice.

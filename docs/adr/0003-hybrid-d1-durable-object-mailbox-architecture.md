# Use D1 for the control plane and per-Inbox Durable Objects for mailbox state

> **Superseded for control-plane storage by ADR 0005.** The per-Inbox Durable Object part remains in force.

OpenAgentMail will use D1 as the global registry and control plane while each Inbox has a SQLite-backed Durable Object that owns mailbox-local state. R2 stores Raw Messages and attachment bytes, and Queues carry asynchronous ingestion, event, webhook, and delivery work.

A Durable Object per Inbox gives serialized, strongly consistent mailbox writes, simplifies threading and idempotency, scales horizontally by inbox, and leaves a natural place for future WebSocket fanout. D1 remains the system of record for organization-level resources and coarse lookup data because querying every inbox object would be impractical.

## Consequences

The Durable Object must remain focused on mailbox state and must not grow into a god object. Some query data will need deliberate projection or duplication into D1. Schema evolution is more complex because per-object migrations run lazily as inbox objects wake up.

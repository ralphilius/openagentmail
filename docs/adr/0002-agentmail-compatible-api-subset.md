# Implement an AgentMail-compatible API subset

The native HTTP API will mirror AgentMail's `/v0` paths, snake_case wire fields, response shapes, and identifier conventions for a deliberately supported subset. The migration goal is that users of the official AgentMail SDKs can point the SDK at an OpenAgentMail deployment by changing only the base URL/environment and API key.

This is a compatibility target, not a promise of feature parity. Unsupported AgentMail operations must fail explicitly rather than silently diverging. We will verify the subset with smoke tests using official SDKs, especially the TypeScript SDK because it already supports a custom `baseUrl`.

## Consequences

Compatibility constrains resource identifiers and response schemas even where a greenfield design might choose differently. In particular, `inbox_id` is the inbox email address and `message_id` is the RFC 822 Message-ID in angle brackets.

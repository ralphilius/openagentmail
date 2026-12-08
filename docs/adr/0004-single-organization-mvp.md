# Keep the MVP operationally single-Organization

The MVP data model includes an Organization boundary, but one deployment is operated for one organization. The MVP does not include customer signup, tenant administration, invitations, billing, organization switching, or per-customer abuse controls.

This keeps the first release focused on the two-way programmable inbox loop. Commercial users may self-host the software under its license, but multi-tenant SaaS infrastructure is explicitly later work rather than an MVP prerequisite.

## Consequences

API keys are effectively organization-scoped operator credentials in the MVP. Schema design should preserve organization IDs so multi-organization operation can be introduced later without rewriting mailbox history.

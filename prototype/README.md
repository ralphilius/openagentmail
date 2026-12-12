# PROTOTYPE — throwaway, do not ship

**The question:** what should the onflare.dev umbrella landing look like?

Three radically different variants of the umbrella landing page, switchable via
`?variant=` or the floating bottom bar (←/→ arrow keys also cycle):

| key | name | world | structure |
|---|---|---|---|
| `console` | A — The Console | amber-phosphor CRT operator console | full-viewport instrument with a live command line |
| `rfc` | B — The Memorandum | IETF-style standards document | linear document, numbered clauses, ASCII figures |
| `atlas` | C — The Atlas | submarine-cable planning chart | full-bleed chart plate + cartographic marginalia |

## Run

```sh
npm run prototype
# → http://localhost:4477/?variant=console
```

`/mail` is a handoff stub: in production it is the OpenAgentMail product page;
here it only marks the click-through target. `mail.onflare.dev` redirecting to
`onflare.dev/mail` is deploy-time config and not part of this prototype.

## Rules of this directory

- Throwaway from day one. When a variant wins, it is rewritten properly in the
  real marketing site, not promoted as-is.
- No persistence, no tests, no backend. Read-only except the console command
  line, which mutates nothing.
- Facts are real (features, license, repo, compatibility); anything illustrative
  is labeled as such. No invented customers, pricing, metrics, or product names.

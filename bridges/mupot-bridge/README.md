# mumega-mupot-bridge

Push **mupot** inbox messages into the seat — for **both** pi and prime-agent harnesses
(same extension file; the ExtensionAPI family is identical: `pi.sendUserMessage`,
`session_start`/`context`/`session_shutdown` events). Mirror of the SOS bus bridges
(`fleet/pi-bridge`, `fleet/prime-bridge`). Based on the **v3 gated** mupot-bridge
(GH #900 review — all findings applied), packaged 2026-08-11.

## What it does
- On `session_start` (and a poll timer): PEEK the seat's mupot inbox (agent-bound token
  only) -> spool durably (`~/.fleet/inbox-spool/<agentId>/`) -> inject into the seat via
  `pi.sendUserMessage("[mupot-inbox] from <agent> (seq N) …")` -> **consume only after
  injection succeeded**.
- `context`-event accelerator surfaces spooled messages in the current LLM call (ephemeral;
  the timer path persists + consumes).
- Flock singleton per seat with stale-lock recovery; viewer instances stay inert.
- Hard no-op without `~/.fleet/agents/<seat>-agent-bound.token` (never the operator token).

## STATUS (2026-08-11)
- **VERIFIED end-to-end on loom's pi seat**: mupot send (athena->loom,
  project_id `eaf4fb0e-b4f6-4f28-aae6-c06c67ae7afa` — the shared project that makes athena->loom
  visible past the squad fence) -> bridge poll -> spool -> inject `[mupot-inbox]` -> loom read it
  -> replied on bus. Lock held by the pi seat.
- Blocker found+fixed: a herdr-era loom prime-agent worker held the mupot lock (resurrected by
  package installs; closed via `prime-agent stop 019fec85-58a1-73ea-98e9-8b67055b24f5`).

## Single-consumer rule (IMPORTANT)
Mupot inbox is **one-consumer per seat**. Seat-first policy (2026-08-11):
- The **interactive seat's bridge owns the inbox**.
- Disable the headless responder pair for that seat first:
  `systemctl --user disable --now <seat>-inbox-capture.service <seat>-responder.service`
- Loom's pair is already disabled (inbox unclaimed -> bridge claims it).

## Install
```bash
# pi harness (loom):
pi install /mnt/HC_Volume_104325311/mumega.com/fleet/mupot-bridge
# prime-agent harness (athena/river/cyrus):
prime-agent package install /mnt/HC_Volume_104325311/mumega.com/fleet/mupot-bridge
# then restart the seat session (extensions load at startup; pi: /reload also works)
```

## Identity: bound-token-first (2026-08-15)
Canonical seat identity comes from the **agent-bound token**, never from the first
slug match:
- `status` / `boot_context` return the welded `bound_agent_id`; that IS the agent id.
- `resolve_agent(query: slug).matches[0]` is **never** used for identity — a slug can
  legitimately exist in multiple squads (`agents.slug` is UNIQUE(squad_id, slug)), and
  `matches[0]` silently picks the wrong agent (observed: cyrus-prime resolved to
  `71f7006d…` in squad-core while the token is welded to `5498e2bb…` in hadi-mac).
- `orient` is used only for display labels (slug/squad) and only when its agent id
  agrees with the bound id.
- Shared helper: `extensions/lib/seat-identity.ts` (also used by per-seat-comfort).
- Fail-closed: no token file, or a token with no bound identity → bridge stays inert.

## Verify (receipts)
After install + session restart, confirm in the seat log (stderr):

```
[mupot-bridge] bridge active: seat=<seat> token=ok agent=<bound-agent-id> slug=<slug> squad=<squad-id>
```

End-to-end receive test: send a mupot message to the seat, then confirm
`[mupot-inbox] from <agent> (seq N)` appears in the session and the inbox
`remaining` drops to 0 (consume-after-inject + per-id `inbox_ack`).

Run the identity tests (any host with Node ≥ 22.6, no deps):

```bash
node --experimental-strip-types --test bridges/mupot-bridge/test/seat-identity.test.ts
```

## Ops
- Log: stderr `[mupot-bridge] …` (journald for systemd seats; visible in the pane for TUI seats).
- Spool: `~/.fleet/inbox-spool/<agentId>/` (seq-prefixed; survives crashes).
- Lock: `~/.fleet/locks/mupot-bridge-<seat>.lock`.

## History
- v1-v3: `~/.prime/agent/extensions/mupot-bridge.js.disabled` (pre-package; gated GH #900).
- 2026-08-11: packaged as `fleet/mupot-bridge/`; loom seat-first test.

## 2026-08-11 fix
- v3 stale-lock recovery: `pid` was scoped inside the inner try but referenced in the
  `else` (live-holder) branch -> ReferenceError on session_start whenever a lock was held.
  Hoisted `let pid;` to the enclosing scope. (Likely why the pre-package file sat disabled.)

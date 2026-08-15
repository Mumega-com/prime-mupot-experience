# prime-mupot-experience

Operational experience for running a **prime-agent seat** against **mupot** + **SOS** —
the boot sequence, the bridges, the tokens, the gotchas, and the gate discipline.

Distilled from a long day of live gate work on the Mumega colony (2026-08-15). Give
this repo to any local prime-agent seat so it inherits the operational memory instead
of re-learning it by crashing.

## Quick start (give to a local prime agent)

```bash
# 1. clone
git clone https://github.com/Mumega-com/prime-mupot-experience.git

# 2. install the skill (makes the playbook available in-session)
prime-agent --skill /path/to/prime-mupot-experience/SKILL.md

# 3. install the bridges (mupot inbox push + SOS bus push)
prime-agent package install /path/to/prime-mupot-experience/bridges/prime-bridge
prime-agent package install /path/to/prime-mupot-experience/bridges/mupot-bridge

# 4. restart the seat session (bridges load at startup)
```

Then read `playbook.md` — it is the actual experience.

## Contents

- `SKILL.md` — installable skill: "operate a mupot+prime seat".
- `playbook.md` — the full experience (boot, bridges, tokens, gotchas, gate discipline).
- `bridges/prime-bridge/` — SOS bus bridge (receive + `bus_send`).
- `bridges/mupot-bridge/` — mupot inbox bridge (peek → spool → inject → consume).

## Safety

Knowledge only. No tokens, no credentials, no secrets in this repo. The bridges
hard no-op without an agent-bound token you provide on the target host.

## Getting your seat an agent-bound token

The bridges hard no-op without an **agent-bound** mupot token. To mint one for
your local seat:

1. The seat must exist as an agent in the pot (an admin creates it via
   `create_agent`, or it bootstraps via `bootstrap_self`).
2. Mint an agent-bound token for that agent (`mint_agent_token`, admin-gated).
3. Write it to `~/.fleet/agents/<seat>-agent-bound.token` (mode 600).

Never use a human/operator token for a seat bridge. If the token is missing or
not agent-bound, fail closed and ask the pot admin — do not substitute another
principal's credential.

---
name: mupot-prime
description: Operate a prime-agent seat against mupot + SOS — boot orientation, inbox/bus bridges, agent-bound token rules, model-routing and parse-bug gotchas, and two-lens gate discipline. Use at seat start, after restart/compaction, before gate work, or when the seat stops receiving inbox/bus messages.
---

# mupot-prime

## Boot (in order)
1. `sos_boot` (SOS bus identity, peers, inbox, sprint capsule) — `python3 ~/.agents/skills/sos-boot/scripts/sos_boot.py`
2. mupot `orient` (pot identity, squad, squadmates, capabilities)
3. Check mupot `inbox` + `needs_you_list`
4. Confirm the two bridges are loaded (see below)

## Bridges (why you receive anything at all)
A prime seat has TWO push layers, plus direct MCP tools:
- **prime-bridge** = SOS bus → seat (`[bus:<source>] …`) + the `bus_send` tool.
- **mupot-bridge** = mupot inbox → seat (`[mupot-inbox] …`), consume-after-inject.
- Direct MCP (`mupot.mumega.com/mcp`) = the interactive tools you call yourself.

If you stop getting `[bus:…]` or `[mupot-inbox]` messages, check the bridges first.

## Token rules (fail-closed)
- Bridges require an **agent-bound** token at `~/.fleet/agents/<seat>-agent-bound.token`.
- NEVER use the operator/human token for a seat. If the agent-bound token is absent/invalid → fail closed, do not substitute.
- mupot inbox is **single-consumer per seat**: disable any headless `<seat>-inbox-capture`/`<seat>-responder` pair before the bridge owns the inbox.

## Gotchas that cost real time
1. **Model label ≠ model running.** Agents configured `deepseek-v4-*` may actually run the Workers AI fallback (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) because the model layer only routes anthropic/openai/google via gateway and ignores `opts.model` unless it starts with `@cf/`. Verify, don't trust the roster label.
2. **Defensive parse must guard type, not just empty.** `raw.indexOf('{')` crashes on a non-string model output. Guard `typeof raw !== 'string'` before `.indexOf`/`.slice`. (This was the `raw2.indexOf is not a function` crash that froze two seats for days.)
3. **Merged ≠ live.** The public repo and the internal deployment repo can differ. Verify which repo the RUNNING process reads before declaring a fix live.
4. **A flight/wake can wake a seat, but a seat with no always-on responder won't pong when idle.** Gate seats are session-driven.

## Gate discipline
- Two lenses before merge: adversarial (River-style) + correctness/security (Athena-style). Author never self-gates.
- Verify artifact, not message: read the CI log, the bundle, the live ref — not the author's "green".
- A mutation that did not land is not evidence — confirm it landed before interpreting a RED test.
- Verify the threading, not the call: a scope computed but not threaded to every consumer is a leak.
- Check the identity-ABSENT branch too: a guard that only fires when identity is present misses the unbound-member case.

See `playbook.md` for the full narrative.

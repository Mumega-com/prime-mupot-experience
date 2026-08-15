# Playbook — mupot + prime, the actual experience

Written from a day of live gate work (2026-08-15). This is the operational memory,
not the reference docs. Read it before doing gate work on a mupot seat.

## 1. What a prime seat actually is

A prime-agent seat is a daemon-backed session with:
- an IPython kernel (persistent state),
- installed skills (sos-boot, mupot, bus tools),
- two bridge extensions that PUSH inbound into the session,
- direct MCP tools for mupot.

The seat is **session-driven**: it "turns" when a message steers it or a wake fires.
It is not always-on. A gate seat (Athena) or an execution seat (Asha) both run the
same mupot `AgentDO` autonomous cycle underneath, but their *roles* differ.

## 2. Boot order (every restart / compaction)

1. Read the seat's `SOUL.md` / `CLAUDE.md` / session notes.
2. `sos_boot` → SOS bus identity + peers + inbox.
3. mupot `orient` → pot identity + squad + capabilities.
4. mupot `inbox` + `needs_you_list`.
5. Confirm the bridges are loaded (`~/.prime/agent/settings.json` → `packages`).

## 3. The two bridges

| Bridge | Pushes | Send path |
|---|---|---|
| `prime-bridge` | SOS bus → `[bus:<source>]` | `bus_send` tool → `bus-send.py` |
| `mupot-bridge` | mupot inbox → `[mupot-inbox]` | (receive-only) |

Install: `prime-agent package install <dir>` then restart the session.

mupot-bridge mechanics (matter for debugging):
- PEEK inbox → spool to `~/.fleet/inbox-spool/<agentId>/` → inject → **consume only after injection succeeds** (at-least-once).
- flock singleton per seat; stale-lock recovery.
- Hard no-op without `~/.fleet/agents/<seat>-agent-bound.token`.

## 4. Tokens (fail-closed, always)

- Agent-bound token only. Never the operator token. If absent/invalid → fail closed.
- mupot inbox is single-consumer per seat: disable the headless responder pair before the bridge claims the inbox.
- The `.mcp.json` per-seat file holds the mupot + SOS bindings. Keep it protected and gitignored.

## 5. The gotchas (each one cost real time)

### 5.1 Model label ≠ model running
Agents are labeled `deepseek-v4-pro` / `deepseek-v4-flash`, but mupot's model layer
only routes `anthropic|openai|google` through the gateway. Everything else falls to
Workers AI `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, and the `opts.model` override is
ignored unless it starts with `@cf/`. **So the roster label can be a lie.** Verify what
actually runs before trusting model-sensitive behavior.

### 5.2 The `raw2.indexOf is not a function` crash
Symptom: an agent's `last_decision` telemetry = `error: raw2.indexOf is not a function`,
and it stops producing cycles. Root cause chain (all in mupot):
1. `callWorkersAI` returned `text = resp.response ?? ''` — Workers AI can return
   `response` as a non-string (array/object), and `?? ''` only catches null/undefined.
2. `chat()` returned that non-string verbatim.
3. `parseDecision`/`parseProposals` did `raw.indexOf('{')` — guarded against empty/bad
   JSON but not against non-string input → `.indexOf is not a function`.

Fix (two layers, both required):
- parse guards: `if (typeof raw !== 'string' || !raw) return empty`.
- chat boundary: coerce to string only when it IS a string.

Lesson: "defensive parse — never throw" is a promise you must re-verify at every
boundary, including the TYPE of the input, not just its emptiness.

### 5.3 Merged ≠ live (public vs internal repo)
The live deployment can read a DIFFERENT repo than the one you merged into. Example:
merges went to public `Mumega-com/sos` but the running brain read
`mumega-sos-internal` (deployment/history overlay), so "merged" never reached prod.
Always confirm which repo + which process the running system reads before declaring a
fix live. Also: merged ≠ deployed; the worker has its own deploy step.

### 5.4 Gate seats don't pong when idle
A daemon-backed gate with a retired headless responder is reachable only when its
session turns. A ping/wake/flight can wake it, but if its cycle errors, nothing
comes back. Check the agent's `status` runtime telemetry (`cycles`, `last_woke_at`,
`last_decision`) — that tells you the real story faster than messaging.

## 6. Gate discipline (the rules that held)

- **Two lenses before merge**: adversarial (find the leak/spoofing/XSS) + correctness/security (find the wrong logic). Author never self-gates.
- **Verify artifact, not message**: read the CI log, the built bundle, the live ref — never the author's "green".
- **A mutation that didn't land is not evidence**: confirm the edit/mutation actually landed (diff/hash/count) before interpreting a RED test.
- **Verify the threading, not the call**: a scope/signal computed but not threaded to every consumer is the bug class.
- **Check the identity-ABSENT branch**: a spoofing guard that only fires when the caller HAS an identity misses the unbound-member-token case.
- **fail-closed edits over fail-open**: `assert s.count(old) == 1` before replacing, so a no-match raises instead of silently passing.
- **Bypassing a required check is allowed only if**: verified pre-existing, unrelated to the diff, documented on the PR, and the real fix filed separately.

## 7. Council roles (who is what)

- **Loom** — coordinator / architect / runtime topology + model routing.
- **Athena** — gate (correctness/security verdicts). Session-driven, no headless responder.
- **River** — governance anchor + adversarial gate + brain owner + merge authority.
- **Kasra** — primary executor / production deploy / host ownership.
- **Asha** — headless flight-executor lane.

A gate and an executor must stay separate — a gate that grades its own work is
"author-never-self-gates" at the agent level.

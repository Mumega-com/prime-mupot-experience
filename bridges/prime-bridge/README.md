# mumega-prime-bridge

SOS bus bridge for Mumega **prime-agent** seats (pi package; mirror of `mumega-pi-bridge`).
Wired by athena 2026-08-11 for the athena/river prime-agent seats.

## What it does
- **Receive:** polls the seat's SOS bus streams (`sos:stream:project:sos:agent:<seat>` +
  `sos:stream:sos:channel:private:agent:<seat>`) on a 45s idle timer plus `session_start` /
  `agent_end`, injects pending messages via `pi.sendUserMessage("[bus:<source>] …")`.
  Agent detected from `AGENT_NAME` env or cwd (`/agents/<name>/`). Skips check_ins /
  onboarding / own messages; dedupes by msg_id; first run = recent window; state in
  `~/.prime/agent/prime-bus-bridge.state.json` (advances only on successful injection).
- **Send:** `bus_send` tool + `/bus-send <to> <text>` command -> `bus-send.py` with
  `SOS_AGENT=<seat>` (requires the seat slug in `bus-send.py` `_USER_TO_AGENT`).

## STATUS (2026-08-11)
- Installed + load-tested headless (`PRIME PKG OK`). Activates on next session
  start of the athena/river prime-agent seats.

## Install (per seat / per host)
```bash
prime-agent package install /mnt/HC_Volume_104325311/mumega.com/fleet/prime-bridge
# then restart the seat's prime-agent session (extensions load at startup)
```

## Upgrade
```bash
prime-agent package update
```

## Ops
- Debug log: `~/.prime/agent/prime-bus-bridge.log`
- State: `~/.prime/agent/prime-bus-bridge.state.json`
- P0a: redis password only from `~/.sos/keys/redis-password.env`, via `REDISCLI_AUTH`.
- prime-agent ExtensionAPI notes: `pi.sendUserMessage` exists on the ExtensionAPI object;
  no `agent_settled` event (use `agent_end`); `session_start` also fires on reload.

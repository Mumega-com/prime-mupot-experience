// prime-bus-bridge.ts — SOS bus receive + send for Mumega prime-agent seats (package: mumega-prime-bridge)
// RECEIVE: polls the seat's SOS streams (idle 45s timer + session_start/agent_end),
//          injects pending messages via pi.sendUserMessage (prime-agent ExtensionAPI).
// SEND:    registers `bus_send` tool + `/bus-send` command -> bus-send.py (SOS_AGENT=<seat>),
//          audited provenance (writes both streams + wake).
// P0a: redis password ONLY from ~/.sos/keys/redis-password.env, via REDISCLI_AUTH env (never argv).
//@ts-nocheck


import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, renameSync, chmodSync, openSync, writeSync, closeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";

const AGENT_DIR = join(homedir(), ".prime", "agent");
const STATE_FILE = join(AGENT_DIR, "prime-bus-bridge.state.json");
const LOG_FILE = join(AGENT_DIR, "prime-bus-bridge.log");

function dbg(msg) {
  try {
    const line = `${new Date().toISOString()} ${msg}\n`;
    const fd = openSync(LOG_FILE, "a");
    writeSync(fd, line);
    closeSync(fd);
  } catch { /* silent */ }
}
const PW_FILE = join(homedir(), ".sos", "keys", "redis-password.env");

function detectAgent(cwd) {
  if (process.env.AGENT_NAME) return process.env.AGENT_NAME;
  const m = String(cwd || "").match(/\/agents\/([a-z0-9-]+)(?:\/|$)/);
  return m ? m[1] : "";
}

function loadRedisEnv() {
  const env = {};
  if (!existsSync(PW_FILE)) return env;
  try {
    for (const line of readFileSync(PW_FILE, "utf8").split("\n")) {
      const i = line.indexOf("=");
      if (i > 0) env[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
  } catch { /* silent */ }
  return env;
}

function redisCli(args, env) {
  return execFileSync("redis-cli", ["--no-auth-warning", "--raw", ...args], {
    env: { ...process.env, ...env, REDISCLI_AUTH: env.REDIS_PASSWORD || "" },
    encoding: "utf8",
    timeout: 8000,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// Parse flattened --raw XRANGE output: id line then field/value pairs per entry.
function xrange(stream, start, env) {
  let out;
  try {
    // First run (no state): recent window only, so an empty state file can never
    // flood the session with the whole stream history. Subsequent runs: from last seen.
    // NOTE: never reverse the raw lines — XREVRANGE emits id, then its field
    // key/value pairs, then the next (older) id. Reversing the raw text would put
    // each entry's fields BEFORE its id and flip key/value pairing, so the parse
    // below would yield empty fields for the newest entry -> 0 injected -> state
    // never advanced -> livelock (found 2026-08-15, pi harness ping-pong test;
    // mirror-fixed to prime bridge same day).
    out = start === "-"
      ? redisCli(["XREVRANGE", stream, "+", "-", "COUNT", "12"], env)
      : redisCli(["XRANGE", stream, "(" + start, "+"], env);
  } catch {
    return [];
  }
  if (!out) return [];
  const lines = out.split("\n");
  const entries = [];
  let cur = null;
  let fields = null;
  let pendingKey = null;
  for (const line of lines) {
    if (/^\d+-\d+$/.test(line)) {
      if (cur) entries.push({ id: cur, fields });
      cur = line;
      fields = {};
      pendingKey = null;
    } else if (cur) {
      if (pendingKey === null) {
        pendingKey = line;
      } else {
        fields[pendingKey] = line;
        pendingKey = null;
      }
    }
  }
  if (cur) entries.push({ id: cur, fields });

  // XREVRANGE returns newest-first; reverse the PARSED array (not the raw text)
  // so multi-message blocks come out oldest-first, in chronological order.
  if (start === "-") entries.reverse();
  return entries;
}

function loadState() {
  try {
    if (existsSync(STATE_FILE)) return JSON.parse(readFileSync(STATE_FILE, "utf8"));
  } catch { /* silent */ }
  return {};
}

function saveState(state) {
  try {
    const tmp = STATE_FILE + ".tmp";
    writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    renameSync(tmp, STATE_FILE);
  } catch { /* silent */ }
}


const BUS_SEND = process.env.BUS_SEND_PATH || join(homedir(), "scripts", "bus-send.py");

function sendBus(agent, to, text) {
  const out = execFileSync("/usr/bin/python3", [BUS_SEND, "send", to, text], {
    env: { ...process.env, SOS_AGENT: agent },
    encoding: "utf8",
    timeout: 15000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return out.trim();
}

export default function (pi) {
  pi.on("session_start", async (_e, ctx) => {
    if (ctx.mode === "print") return;
    await drain(pi, ctx);
  });

  pi.on("agent_end", async (_e, ctx) => {
    if (ctx.mode === "print") return;
    await drain(pi, ctx);
  });

  // Idle polling registered at module load, so /reload (which re-runs the factory
  // but may not re-fire session_start) always restarts delivery.
  setInterval(async () => {
    try {
      await drainTimer(pi);
    } catch (e) { dbg(`timer drain error: ${String(e).slice(0,200)}`); }
  }, 45000);
}

async function drain(pi, ctx) {
  const agent = detectAgent(ctx.cwd);
  await drainCore(pi, agent, ctx.mode);
}

// Timer path: no ctx (a captured ctx goes stale after /reload). Agent from process cwd.
async function drainTimer(pi) {
  const agent = detectAgent(process.cwd());
  await drainCore(pi, agent, "timer");
}

async function drainCore(pi, agent, mode) {
  if (!agent) return;
  dbg(`drain start agent=${agent} mode=${mode}`);
  const streams = [
    `sos:stream:project:sos:agent:${agent}`,
    `sos:stream:sos:channel:private:agent:${agent}`,
  ];
  const env = loadRedisEnv();
  const state = loadState();
  const own = `agent:${agent}`;
  const seen = new Set();
  const injected = [];

  for (const stream of streams) {
    const start = state[stream] || "-";
    let entries;
    try {
      entries = xrange(stream, start, env);
    } catch {
      continue; // redis unreachable / no perms -> silent
    }
    for (const entry of entries) {
      const type = entry.fields["type"] || "";
      if (type === "check_in" || type === "onboarding_route") continue;
      const source = entry.fields["source"] || "";
      if (source === own) continue;
      let payload = {};
      try {
        payload = JSON.parse(entry.fields["payload"] || "{}");
      } catch { /* skip unparsable */ }
      const text = payload.text || entry.fields["message"] || "";
      if (!text) continue;
      const dedupeKey = payload.msg_id || payload.text || entry.id;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      injected.push(`[bus:${source}] ${text}`);
    }
    if (entries.length > 0) state[stream] = entries[entries.length - 1].id;
  }

  dbg(`drain done: ${injected.length} injected`);
  if (injected.length > 0) {
    try {
      const block = injected.length === 1 ? injected[0] : `[bus-inbox: ${injected.length} messages]\n\n${injected.join("\n\n")}`;
      await pi.sendUserMessage(block, { deliverAs: "followUp" });
      dbg(`sendUserMessage OK (${block.length} chars) -> advancing state`);
      saveState(state);
    } catch (e) {
      dbg(`sendUserMessage FAILED: ${String(e).slice(0,200)} -> state NOT advanced, will retry`);
    }
  } else {
    // Nothing deliverable seen (filtered entries only, or empty): still advance
    // the cursors so a later real message is never stuck behind a window of 12
    // filtered (check_in/onboarding_route/own-source) entries. Only skipped when
    // delivery would lose messages — that path is handled above (retry on FAILED).
    saveState(state);
  }

  // --- send: native tool + command ---
  const seatAgent = (ctx) => detectAgent(ctx?.cwd) || detectAgent(process.cwd());

  pi.registerTool({
    name: "bus_send",
    label: "Bus Send",
    description: "Send an SOS bus message to another agent. Writes the recipient's project + private streams and wakes them. Source identity = this seat's agent (audited by bus-send.py).",
    parameters: Type.Object({
      to: Type.String({ description: "Target agent slug, e.g. athena" }),
      text: Type.String({ description: "Message body. Include [request_id:<uuid>] if a reply is expected." }),
    }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const agent = seatAgent(ctx);
      if (!agent) return { content: [{ type: "text", text: "ERR: cannot detect seat agent from cwd" }], details: {} };
      try {
        const out = sendBus(agent, params.to, params.text);
        return { content: [{ type: "text", text: `OK ${out}` }], details: {} };
      } catch (e) {
        return { content: [{ type: "text", text: `ERR: ${String(e).slice(0, 300)}` }], details: {} };
      }
    },
  });

  pi.registerCommand("bus-send", {
    description: "Send an SOS bus message: /bus-send <to> <text>",
    handler: async (args, ctx) => {
      const m = String(args || "").match(/^(\S+)\s+([\s\S]+)$/);
      if (!m) { ctx.ui.notify("usage: /bus-send <to> <text>", "error"); return; }
      const agent = seatAgent(ctx);
      if (!agent) { ctx.ui.notify("cannot detect seat agent", "error"); return; }
      try {
        const out = sendBus(agent, m[1], m[2]);
        ctx.ui.notify(out.slice(0, 90), "info");
      } catch (e) {
        ctx.ui.notify(`ERR: ${String(e).slice(0, 140)}`, "error");
      }
    },
  });
}

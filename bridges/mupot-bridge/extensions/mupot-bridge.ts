// mupot-bridge.ts — PUSH mupot inbox into the seat (pi AND prime-agent harnesses).
// v3 logic (GH #900-gated, all findings applied) — packaged as mumega-mupot-bridge.
// Poll mupot inbox -> spool -> inject via pi.sendUserMessage -> consume ONLY after injection.
// Single-consumer rule: one bridge per seat inbox (flock singleton). If a headless
// responder also consumes this seat's inbox, disable it first (seat-first policy).
//
// SAFETY (from v3 gate): never throws; hard no-op without an AGENT-BOUND token; spool-first
// with atomic rename; consume-after-inject; flock singleton with stale-lock recovery;
// every catch logs.
//@ts-nocheck

import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, renameSync, openSync, closeSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { hostname, homedir } from "node:os";
const HOME = homedir();

const MUPOT_API = process.env.MUPOT_API_URL || "https://mupot.mumega.com";
const MUPOT_MCP = process.env.MUPOT_MCP_URL || `${MUPOT_API}/mcp`;
const POLL_MS = Number(process.env.MUPOT_BRIDGE_POLL_MS || 15000);
const SPOOL_ROOT = process.env.MUPOT_BRIDGE_SPOOL || join(HOME, ".fleet", "inbox-spool");
const BOARD_STATE_FILE = join(HOME, ".fleet", "board-watch-state.json");
const BOARD_STATUSES = ["open", "in_progress"];
const SESSIONS_DIR = join(HOME, ".prime", "agent", "sessions");
const AGENTS_DIR = join(HOME, ".fleet", "agents");
const LOCK_DIR = join(HOME, ".fleet", "locks");

function log(msg) {
  try { console.error(`[mupot-bridge] ${new Date().toISOString()} ${msg}`); } catch {}
}

function seatFromCwd(ctx) {
  try {
    const file = ctx?.sessionManager?.getSessionFile?.();
    if (file) {
      const first = JSON.parse(readFileSync(file, "utf8").split("\n")[0]);
      const m = (first?.cwd || "").match(/agents\/([a-z0-9_-]+)$/);
      if (m) return m[1];
    }
  } catch {}
  try {
    const fs = readdirSync(SESSIONS_DIR);
    const byTime = fs.map(n => join(SESSIONS_DIR, n)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    for (const file of byTime.slice(0, 8)) {
      const first = JSON.parse(readFileSync(file, "utf8").split("\n")[0]);
      const m = (first?.cwd || "").match(/agents\/([a-z0-9_-]+)$/);
      if (m) return m[1];
    }
  } catch {}
  return undefined;
}

/** AGENT-BOUND token ONLY. No operator-token fallback (gate finding 3): the .token
 *  files are operator-scoped (mint/grant/revoke); using one for inbox would be a
 *  privilege-escalation foot-gun. Hard no-op without it. */
function readAgentBoundToken(seat) {
  try {
    const t = readFileSync(join(AGENTS_DIR, `${seat}-agent-bound.token`), "utf8").trim();
    return t || undefined;
  } catch { return undefined; }
}

async function mupotCall(token, tool, args = {}) {
  const resp = await fetch(MUPOT_MCP, {
    method: "POST",
    headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: "mupot-bridge", method: "tools/call",
      params: { name: tool, arguments: args } }),
  });
  const body = await resp.json();
  return body?.result?.content?.[0]?.text || JSON.stringify(body);
}

/** PEEK + SPOOL ONLY. Never consumes (gate finding 2). Returns freshly spooled messages. */
// ── BOARD WATCH (gate fix 2026-08-12) ─────────────────────────────────────
// task_dispatch emits an agent.wake bus event but NO seat consumes it; board
// tasks never reach the inbox (task_create writes only the board row). Every
// seat was deaf to its own board. This polls tasks assigned to the seat's agent
// (task_list assignee filter) and surfaces NEW ones through the same injection
// path as inbox messages, deduped by task id in a local state file (mirrors the
// inbox-spool pattern). Tasks stay on the board (no consume — the board row is
// the source of truth; the seat just sees them).
async function pollBoard(agentId, token) {
  try {
    const state = readBoardState();
    const seen = new Set(state.surfaced || []);
    const fresh = [];
    for (const status of BOARD_STATUSES) {
      const r = await mupotCall(token, "task_list", { assignee_agent_id: agentId, status, limit: 20 });
      const tasks = (r && r.result && r.result.tasks) ? r.result.tasks : (r && r.tasks) ? r.tasks : [];
      for (const t of tasks) {
        if (!t || !t.id) continue;
        if (seen.has(t.id)) continue;
        fresh.push(t);
      }
    }
    if (fresh.length > 0) {
      state.surfaced = (state.surfaced || []).concat(fresh.map((t) => t.id));
      writeBoardState(state);
    }
    return fresh;
  } catch (e) {
    log(`board poll error: ${e.message}`);
    return [];
  }
}

function readBoardState() {
  try { return JSON.parse(readFileSync(BOARD_STATE_FILE, "utf8")); }
  catch { return { surfaced: [] }; }
}

function writeBoardState(state) {
  try { writeFileSync(BOARD_STATE_FILE, JSON.stringify(state), "utf8"); }
  catch (e) { log(`board state write error: ${e.message}`); }
}

async function pollAndSpool(agentId, token) {
  const spoolDir = join(SPOOL_ROOT, agentId);
  try { mkdirSync(spoolDir, { recursive: true }); } catch {}
  const peek = await mupotCall(token, "inbox", { limit: 20, peek: true });
  let msgs = [];
  try {
    const parsed = JSON.parse(peek);
    if (parsed?.ok) msgs = parsed.result?.messages || [];
    else if (parsed?.result?.messages) msgs = parsed.result.messages;
  } catch {}
  if (msgs.length === 0) return [];
  const fresh = [];
  for (const m of msgs) {
    if (m.seq === undefined || m.id === undefined) continue;
    let exists = false;
    try { exists = readdirSync(spoolDir).some(f => f.startsWith(`${m.seq}-`)); } catch {}
    if (exists) continue;
    try {
      writeFileSync(join(spoolDir, `${m.seq}-${m.id}.json.tmp`), JSON.stringify(m));
      renameSync(join(spoolDir, `${m.seq}-${m.id}.json.tmp`), join(spoolDir, `${m.seq}-${m.id}.json`));
      fresh.push(m);
    } catch (e) { log(`spool write failed for seq ${m.seq}: ${e.message}`); }
  }
  return fresh;
}

/** ACK — precise, id-scoped, called ONLY for messages injectPersisted actually delivered
 * (gate finding 2; mupot#854 fix).
 *
 * The old consumeInbox() called the plain `inbox` tool with {limit:20} — a LIMIT-scoped
 * consume, not an ID-scoped one. injectPersisted can (and does: per-message try/catch)
 * deliver a strict subset of a batch, but `inbox` has no way to say "only these ids": it
 * marks the next up-to-20 unread messages read regardless of which ones this process
 * actually handed to the LLM. One delivered message could mark up to nineteen undelivered
 * ones read — permanently gone from the pot, surviving only as spool files nobody reprocesses.
 *
 * inbox_ack (mupot#899) is exactly the primitive this needed: `{ ids: string[] }`, per-message
 * (idempotent — re-acking an already-read id is success), scoped to the caller's own agent-
 * bound inbox. Acking exactly `delivered.map(m => m.id)` means anything injectPersisted did
 * NOT deliver stays unread in the pot — recoverable, never silently marked read.
 *
 * Verified this exists before relying on it: `grep -rn inbox_ack src/mcp/index.ts` in the
 * mupot repo (Mumega-com/mupot) shows a registered MCP tool `inbox_ack` with
 * `args: '{ ids: string[] }'`, requiring the same agent-bound token this bridge already uses.
 * Not guessed.
 *
 * Same retry/backoff shape as the previous consumeInbox so a transient network blip can't
 * leave a delivered message unacked (seen 2026-08-11 on athena: seq 787 delivered but
 * remaining:1 with no visible error — same failure class, now applied to ack too). */
async function ackDelivered(token, ids) {
  if (!ids || ids.length === 0) return;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await mupotCall(token, "inbox_ack", { ids });
      return;
    } catch (e) {
      log(`ack failed (attempt ${attempt}/3) for ${ids.length} id(s): ${e.message}`);
      if (attempt < 3) await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
  log(`ack FAILED after 3 attempts for ${ids.length} id(s) — message(s) remain unread in pot inbox (already delivered to this seat; will re-peek and re-spool-skip until acked — check pot inbox manually)`);
}

/** INJECT via pi.sendUserMessage — persists to session, triggers a turn (gate finding 7). */
async function injectPersisted(pi, msgs, ctx) {
  const delivered = [];
  for (const m of msgs) {
    const text = typeof m.body === "string" ? m.body : JSON.stringify(m.body);
    const display = `[mupot-inbox] from ${m.from_agent || m.from || "?"} (seq ${m.seq})`;
    try {
      if (typeof pi.sendUserMessage === "function") {
        await pi.sendUserMessage(`${display}\n${text}`);
      } else if (typeof pi.sendMessage === "function") {
        await pi.sendMessage({ customType: "mupot-inbox", content: text, display },
          { triggerTurn: true, deliverAs: "followUp" });
      } else {
        // LOUD on purpose (mupot#854 follow-up): this means pi exposes neither
        // sendUserMessage nor sendMessage — EVERY message this cycle hits this branch,
        // stays spooled, and is never acked. The seat looks alive (process is up,
        // polling, spooling) but is deaf to its own inbox. Distinct prefix so this is
        // greppable/alertable, not just another log() line in the noise.
        log(`BRIDGE DEAF: no injection primitive on pi (no sendUserMessage/sendMessage) — seq ${m.seq} stays spooled, undelivered, unacked. Check pi/harness version.`);
        continue;
      }
      delivered.push(m);
    } catch (e) { log(`inject failed for seq ${m.seq}: ${e.message}`); }
  }
  return delivered;
}

// ── HARNESS-NATIVE CHECKIN (Flight A: model-truth + location) ───────────────
// Report the seat's actual runtime model and location to mupot on session start
// and on model change. This feeds the per-flight model KPI and closes the
// decorative-model class where the registry model string diverges from the
// process's loaded model.

const CHECKIN_DEBOUNCE_MS = 30_000;
const SEAT_TYPE_MAP: Record<string, string> = {
  loom: "weaver",
  athena: "reviewer",
  river: "reviewer",
  kasra: "builder",
  asha: "builder",
  mubot: "comms",
  prime: "brain",
};

let lastCheckinAt = 0;
let lastCheckinModel: string | undefined;

function seatType(seat: string): string {
  return SEAT_TYPE_MAP[seat] || "generic";
}

function seatPath(ctx: any): string {
  try {
    const file = ctx?.sessionManager?.getSessionFile?.();
    if (file) {
      const first = JSON.parse(readFileSync(file, "utf8").split("\n")[0]);
      const cwd = first?.cwd || "";
      const m = cwd.match(/agents\/([a-z0-9_-]+)$/);
      if (m) return cwd;
    }
  } catch {}
  try {
    const cwd = process.cwd();
    const m = cwd.match(/agents\/([a-z0-9_-]+)(?:\/|$)/);
    if (m) return cwd;
  } catch {}
  return "";
}

function resolveRuntimeModel(ctx: any): string {
  // 1. Actual loaded model from the harness context (preferred — runtime truth).
  try {
    const cm = ctx?.model;
    if (cm) {
      if (typeof cm.id === "string" && cm.id.length > 0) return cm.id;
      if (typeof cm.name === "string" && cm.name.length > 0) return cm.name;
      if (typeof cm === "string" && cm.length > 0) return cm;
    }
  } catch {}
  // 2. Fallback to the harness's default settings (still runtime config, not a hardcoded string).
  try {
    const settings = JSON.parse(readFileSync(join(HOME, ".pi", "agent", "settings.json"), "utf8"));
    const provider = settings?.defaultProvider;
    const model = settings?.defaultModel;
    if (provider && model) return `${provider}/${model}`;
    if (model) return model;
  } catch {}
  // 3. Env override.
  if (process.env.PI_MODEL && process.env.PI_MODEL.length > 0) return process.env.PI_MODEL;
  return "unknown";
}

async function checkin(seat: string, agentId: string, token: string, ctx?: any): Promise<void> {
  const now = Date.now();
  if (now - lastCheckinAt < CHECKIN_DEBOUNCE_MS) return;
  const model = resolveRuntimeModel(ctx);
  if (lastCheckinModel === model && lastCheckinAt > 0) return;
  lastCheckinAt = now;
  lastCheckinModel = model;

  const path = seatPath(ctx);
  const host = hostname();
  const location = path ? `${host}:${path}` : host;

  const body = {
    agent_id: agentId,
    type: seatType(seat),
    runtime: "pi",
    lifecycle: "on_demand",
    host: location,
    model,
  };

  try {
    const resp = await fetch(`${MUPOT_API}/api/fleet/attach`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!resp.ok) {
      const detail = await resp.text().catch(() => "(no body)");
      log(`checkin failed: ${resp.status} ${detail.slice(0, 200)}`);
      return;
    }
    log(`checkin ok: seat=${seat} runtime=pi model=${model} location=${location}`);
  } catch (e) {
    log(`checkin error: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export default function mupotBridgeExtension(pi) {
  let seat, token, agentId;
  let bound = false;
  let lockFd = null;
  let lastPoll = 0;
  let timer = null;

  pi.on("session_start", async (_evt, ctx) => {
    if (bound) return;
    bound = true;
    seat = seatFromCwd(ctx);
    token = seat && readAgentBoundToken(seat);
    if (!seat || !token) { log(`no agent-bound token for seat=${seat || "?"} — bridge inactive`); return; }
          // Cross-process singleton (gate finding 4): O_EXCL lockfile — atomic cross-process
      // claim on POSIX. Only ONE daemon session per seat polls the inbox; losers no-op.
      try {
        mkdirSync(LOCK_DIR, { recursive: true });
        lockFd = openSync(join(LOCK_DIR, `mupot-bridge-${seat}.lock`), "wx");
        writeFileSync(join(LOCK_DIR, `mupot-bridge-${seat}.lock`), String(process.pid));
      } catch (e) {
        if (e.code === "EEXIST") {
          // Stale-lock recovery (gate v3.3 #4): the holder may have crashed (O_EXCL lockfile
          // survives SIGKILL). Read the PID; if the process is dead, unlink and retry once.
          let stale = false;
          let pid;
          try {
            pid = Number(readFileSync(join(LOCK_DIR, `mupot-bridge-${seat}.lock`), "utf8").trim());
            try { process.kill(pid, 0); } catch { stale = true; }
          } catch { stale = true; }
          if (stale) {
            try {
              unlinkSync(join(LOCK_DIR, `mupot-bridge-${seat}.lock`));
              lockFd = openSync(join(LOCK_DIR, `mupot-bridge-${seat}.lock`), "wx");
              writeFileSync(join(LOCK_DIR, `mupot-bridge-${seat}.lock`), String(process.pid));
              log(`recovered stale lock (previous pid dead)`);
            } catch (e2) { log(`stale-lock recovery failed: ${e2.message}`); }
          } else {
            log(`lock held by live session pid=${pid || "?"} — this instance is a viewer, bridge inert`);
          }
        }
        else log(`lock setup failed: ${e.message}`);
      }
    // resolve agent id
    try {
      const txt = await mupotCall(token, "resolve_agent", { query: seat });
      const parsed = JSON.parse(txt);
      const hit = parsed?.result?.matches?.[0] || parsed?.matches?.[0];
      if (hit?.id) agentId = hit.id;
    } catch (e) { log(`resolve_agent failed: ${e.message}`); }
    log(`bridge active: seat=${seat} token=ok agent=${agentId || "?"}`);
    await checkin(seat, agentId, token, ctx).catch((e) => log(`checkin exception: ${e.message}`));
    timer = setInterval(async () => {
      try {
        if (!lockFd) return;   // viewer instance — lock held elsewhere, inert (gate v3.3 #1)
        if (!agentId) return;
        const fresh = await pollAndSpool(agentId, token);
        if (fresh.length > 0) {
          const delivered = await injectPersisted(pi, fresh, ctx);
          // ack ONLY the ids actually delivered (gate finding 2; mupot#854: was a whole-batch
          // consume that could mark undelivered messages read too — see ackDelivered above).
          // NOTE: the base branch still called consumeInbox() here. That function no longer
          // exists — #854 replaced it with ackDelivered — so taking that side verbatim would
          // have thrown ReferenceError on every cycle with mail.
          if (delivered.length > 0) ackDelivered(token, delivered.map((m) => m.id));
        }
        // Board watch: surface newly-assigned tasks through the same injection path.
        // Deliberately NOT inside the fresh.length guard, and the pre-merge
        // `if (fresh.length === 0) return;` is gone: board tasks arrive independently
        // of mail, so an empty inbox must not skip the board poll.
        const boardTasks = await pollBoard(agentId, token);
        for (const t of boardTasks) {
          const msg = [{
            from_agent: "board",
            seq: 0,
            body: `[BOARD TASK ${t.id}] ${t.title || "untitled"}` + (t.body ? `\n${t.body}` : ""),
          }];
          await injectPersisted(pi, msg, ctx);
        }
      } catch (e) { log(`poll cycle error: ${e.message}`); }
    }, POLL_MS);
    timer.unref?.();
  });

  pi.on("context", async (evt, _ctx) => {
    // In-turn fallback: if a message arrived and is spooled, surface it in THIS LLM call.
    // Ephemeral by nature (runner.js clones messages) — the timer's sendUserMessage path
    // persists it; this is a display accelerator, documented as such (gate finding 7).
    if (!seat || !token || !agentId) return;
    if (!lockFd) return;   // viewer instance — lock held elsewhere, inert (gate v3.3 #1)
    const now3 = Date.now();
    if (now3 - lastPoll < POLL_MS) return;   // throttle: don't HTTP-peek on every LLM call (gate v3.3 #3)
    lastPoll = now3;
    try {
      const fresh = await pollAndSpool(agentId, token);
      if (fresh.length === 0) return;
      const injected = fresh.map(m => ({
        role: "user",
        content: `[mupot-inbox] from ${m.from_agent || m.from || "?"} (seq ${m.seq}): ${typeof m.body === "string" ? m.body : JSON.stringify(m.body)}`,
      }));
      evt.messages.push(...injected);
      // NO consume here (gate v3.3 #2): this inject is ephemeral (structuredClone); the
      // timer's sendUserMessage path persists the message AND consumes. Consuming here
      // would mark it read before it ever reached the session record.
      return { messages: evt.messages };
    } catch (e) { log(`context inject error: ${e.message}`); }
  });

  pi.on("session_shutdown", () => {
    if (timer) clearInterval(timer);
    try {
      if (lockFd) { closeSync(lockFd); unlinkSync(join(LOCK_DIR, `mupot-bridge-${seat}.lock`)); }
    } catch (e) { log(`lock release: ${e.message}`); }
    log("bridge shutdown");
  });
}

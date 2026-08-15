// per-seat-comfort.ts — curated mupot tools for each seat (harness-native-mupot lane 4).
// Adds native pi/prime-agent tools that wrap mupot MCP calls. The pot's grants still govern;
// this extension only makes the existing authority reachable.
//
// Seat toolsets:
//   - River (reviewer): board + routine tools
//   - Asha (builder): inbox + task lifecycle tools
//   - Loom (weaver): squad_message + task_list + routine_run_now
//
// SAFETY: agent-bound token only; errors returned as text; never throws in session_start.
//@ts-nocheck

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hostname } from "node:os";
import { Type } from "typebox";

const MUPOT_API = process.env.MUPOT_API_URL || "https://mupot.mumega.com";
const MUPOT_MCP = process.env.MUPOT_MCP_URL || `${MUPOT_API}/mcp`;
const AGENTS_DIR = "/home/mumega/.fleet/agents";
const SESSIONS_DIR = "/home/mumega/.prime/agent/sessions";

function log(msg) {
  try { console.error(`[per-seat-comfort] ${new Date().toISOString()} ${msg}`); } catch {}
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
  return undefined;
}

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
    body: JSON.stringify({ jsonrpc: "2.0", id: "per-seat-comfort", method: "tools/call",
      params: { name: tool, arguments: args } }),
  });
  const text = await resp.text();
  try {
    const body = JSON.parse(text);
    return body?.result?.content?.[0]?.text || JSON.stringify(body);
  } catch {
    return text;
  }
}

function resultText(text) {
  return { content: [{ type: "text", text }] };
}

function toolError(e) {
  const msg = e instanceof Error ? e.message : String(e);
  return resultText(`ERR: ${msg.slice(0, 400)}`);
}

function parseMcpResponse(text) {
  try {
    const parsed = JSON.parse(text);
    if (parsed.ok && parsed.result !== undefined) return JSON.stringify(parsed.result, null, 2);
    if (!parsed.ok && parsed.error) return `ERR: ${JSON.stringify(parsed.error)}`;
  } catch {}
  return text;
}

async function callMcp(token, tool, args) {
  const raw = await mupotCall(token, tool, args);
  return parseMcpResponse(raw);
}

// ── Loom weaver tools ────────────────────────────────────────────────────────

function registerLoom(pi, token, agentId) {
  pi.registerTool({
    name: "loom_squad_message",
    label: "Squad message",
    description: "Send a message to a squad channel via mupot.",
    parameters: Type.Object({
      squad_id: Type.String({ description: "Target squad id" }),
      message: Type.String({ description: "Message body" }),
    }),
    async execute(_id, params, _signal, _onUpdate) {
      try { return resultText(await callMcp(token, "squad_message", { squad_id: params.squad_id, message: params.message })); }
      catch (e) { return toolError(e); }
    },
  });

  pi.registerTool({
    name: "loom_task_list",
    label: "My tasks",
    description: "List tasks assigned to this seat.",
    parameters: Type.Object({
      status: Type.Optional(Type.String({ description: "Filter by status" })),
      limit: Type.Optional(Type.Number({ default: 20 })),
    }),
    async execute(_id, params, _signal, _onUpdate) {
      try {
        const args = { assignee_agent_id: agentId, limit: params.limit ?? 20 };
        if (params.status) args.status = params.status;
        return resultText(await callMcp(token, "task_list", args));
      } catch (e) { return toolError(e); }
    },
  });

  pi.registerTool({
    name: "loom_routine_run_now",
    label: "Run routine now",
    description: "Trigger a manual routine run.",
    parameters: Type.Object({
      routine_id: Type.String({ description: "Routine id" }),
    }),
    async execute(_id, params, _signal, _onUpdate) {
      try {
        const idempotency = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        return resultText(await callMcp(token, "routine_run_now", { routine_id: params.routine_id, idempotency_key: idempotency }));
      } catch (e) { return toolError(e); }
    },
  });

  pi.registerCommand("loom-squad-message", {
    description: "Send a squad message: /loom-squad-message <squad_id> <message>",
    handler: async (args, ctx) => {
      const m = String(args || "").match(/^(\S+)\s+([\s\S]+)$/);
      if (!m) { ctx.ui.notify("usage: /loom-squad-message <squad_id> <message>", "error"); return; }
      try {
        const out = await callMcp(token, "squad_message", { squad_id: m[1], message: m[2] });
        ctx.ui.notify(out.slice(0, 120), out.startsWith("ERR:") ? "error" : "info");
      } catch (e) { ctx.ui.notify(`ERR: ${e.message}`, "error"); }
    },
  });
}

// ── River reviewer tools ───────────────────────────────────────────────────

function registerRiver(pi, token, agentId) {
  pi.registerTool({
    name: "river_board",
    label: "Squad board",
    description: "Show the kanban-style task board for a squad.",
    parameters: Type.Object({
      squad_id: Type.Optional(Type.String({ description: "Squad id (omit for default squad)" })),
      limit: Type.Optional(Type.Number({ default: 100 })),
    }),
    async execute(_id, params, _signal, _onUpdate) {
      try { return resultText(await callMcp(token, "task_board", { squad_id: params.squad_id, limit: params.limit ?? 100 })); }
      catch (e) { return toolError(e); }
    },
  });

  pi.registerTool({
    name: "river_routines",
    label: "Routines",
    description: "List routines in a project.",
    parameters: Type.Object({
      project_id: Type.String({ description: "Project id" }),
      status: Type.Optional(Type.String({ description: "Filter by status" })),
      limit: Type.Optional(Type.Number({ default: 20 })),
    }),
    async execute(_id, params, _signal, _onUpdate) {
      try {
        const args = { project_id: params.project_id, limit: params.limit ?? 20 };
        if (params.status) args.status = params.status;
        return resultText(await callMcp(token, "routine_list", args));
      } catch (e) { return toolError(e); }
    },
  });

  pi.registerTool({
    name: "river_routine_run_now",
    label: "Run routine now",
    description: "Trigger a manual routine run.",
    parameters: Type.Object({
      routine_id: Type.String({ description: "Routine id" }),
    }),
    async execute(_id, params, _signal, _onUpdate) {
      try {
        const idempotency = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        return resultText(await callMcp(token, "routine_run_now", { routine_id: params.routine_id, idempotency_key: idempotency }));
      } catch (e) { return toolError(e); }
    },
  });

  pi.registerTool({
    name: "river_routine_runs",
    label: "Routine runs",
    description: "List recent runs of a routine or project.",
    parameters: Type.Object({
      project_id: Type.String({ description: "Project id" }),
      routine_id: Type.Optional(Type.String({ description: "Routine id" })),
      limit: Type.Optional(Type.Number({ default: 20 })),
    }),
    async execute(_id, params, _signal, _onUpdate) {
      try {
        const args = { project_id: params.project_id, limit: params.limit ?? 20 };
        if (params.routine_id) args.routine_id = params.routine_id;
        return resultText(await callMcp(token, "routine_run_list", args));
      } catch (e) { return toolError(e); }
    },
  });

  pi.registerCommand("river-board", {
    description: "Show squad board: /river-board [squad_id]",
    handler: async (args, ctx) => {
      try {
        const out = await callMcp(token, "task_board", { squad_id: args || undefined });
        ctx.ui.notify(out.slice(0, 120), out.startsWith("ERR:") ? "error" : "info");
      } catch (e) { ctx.ui.notify(`ERR: ${e.message}`, "error"); }
    },
  });
}

// ── Asha builder tools ──────────────────────────────────────────────────────

function registerAsha(pi, token, agentId) {
  pi.registerTool({
    name: "asha_inbox",
    label: "My inbox",
    description: "Peek at assigned mupot inbox messages.",
    parameters: Type.Object({
      limit: Type.Optional(Type.Number({ default: 20 })),
    }),
    async execute(_id, params, _signal, _onUpdate) {
      try { return resultText(await callMcp(token, "inbox", { limit: params.limit ?? 20, peek: true })); }
      catch (e) { return toolError(e); }
    },
  });

  pi.registerTool({
    name: "asha_inbox_ack",
    label: "Ack inbox",
    description: "Mark inbox messages as read by id.",
    parameters: Type.Object({
      ids: Type.Array(Type.String(), { description: "Message ids" }),
    }),
    async execute(_id, params, _signal, _onUpdate) {
      try { return resultText(await callMcp(token, "inbox_ack", { ids: params.ids })); }
      catch (e) { return toolError(e); }
    },
  });

  pi.registerTool({
    name: "asha_tasks",
    label: "My tasks",
    description: "List tasks assigned to Asha.",
    parameters: Type.Object({
      status: Type.Optional(Type.String({ description: "Filter by status" })),
      limit: Type.Optional(Type.Number({ default: 20 })),
    }),
    async execute(_id, params, _signal, _onUpdate) {
      try {
        const args = { assignee_agent_id: agentId, limit: params.limit ?? 20 };
        if (params.status) args.status = params.status;
        return resultText(await callMcp(token, "task_list", args));
      } catch (e) { return toolError(e); }
    },
  });

  pi.registerTool({
    name: "asha_task_take",
    label: "Take task",
    description: "Set a task to in_progress.",
    parameters: Type.Object({
      task_id: Type.String({ description: "Task id" }),
    }),
    async execute(_id, params, _signal, _onUpdate) {
      try { return resultText(await callMcp(token, "task_update", { task_id: params.task_id, status: "in_progress" })); }
      catch (e) { return toolError(e); }
    },
  });

  pi.registerTool({
    name: "asha_task_done",
    label: "Done task",
    description: "Set a task to done.",
    parameters: Type.Object({
      task_id: Type.String({ description: "Task id" }),
    }),
    async execute(_id, params, _signal, _onUpdate) {
      try { return resultText(await callMcp(token, "task_update", { task_id: params.task_id, status: "done" })); }
      catch (e) { return toolError(e); }
    },
  });

  pi.registerTool({
    name: "asha_task_verdict",
    label: "Task verdict",
    description: "Submit a review verdict on a task (approved or rejected).",
    parameters: Type.Object({
      task_id: Type.String({ description: "Task id" }),
      verdict: Type.String({ description: "approved | rejected" }),
      note: Type.Optional(Type.String({ description: "Optional note" })),
    }),
    async execute(_id, params, _signal, _onUpdate) {
      try {
        const v = params.verdict;
        if (!["approved", "rejected"].includes(v)) {
          return resultText("ERR: verdict must be approved or rejected (the pot's task_verdict vocabulary)");
        }
        return resultText(await callMcp(token, "task_verdict", { task_id: params.task_id, verdict: v, note: params.note }));
      } catch (e) { return toolError(e); }
    },
  });

  pi.registerCommand("asha-tasks", {
    description: "Show Asha's tasks: /asha-tasks [status]",
    handler: async (args, ctx) => {
      try {
        const out = await callMcp(token, "task_list", { assignee_agent_id: agentId, status: args || undefined });
        ctx.ui.notify(out.slice(0, 120), out.startsWith("ERR:") ? "error" : "info");
      } catch (e) { ctx.ui.notify(`ERR: ${e.message}`, "error"); }
    },
  });
}

// ── factory ──────────────────────────────────────────────────────────────────

const COMFORT_SEATS = new Set(["loom", "river", "asha"]);

export default function perSeatComfortExtension(pi) {
  pi.on("session_start", async (_evt, ctx) => {
    try {
      const seat = seatFromCwd(ctx);
      if (!seat || !COMFORT_SEATS.has(seat)) return;
      const token = readAgentBoundToken(seat);
      if (!token) { log(`no agent-bound token for seat=${seat}`); return; }

      // resolve agent id for self-filtered calls
      let agentId;
      try {
        const txt = await mupotCall(token, "resolve_agent", { query: seat });
        const parsed = JSON.parse(txt);
        agentId = parsed?.result?.matches?.[0]?.id || parsed?.matches?.[0]?.id;
      } catch (e) { log(`resolve_agent failed: ${e.message}`); }

      if (seat === "loom") registerLoom(pi, token, agentId);
      if (seat === "river") registerRiver(pi, token, agentId);
      if (seat === "asha") registerAsha(pi, token, agentId);

      log(`comfort registered: seat=${seat} tools=${seat}`);
    } catch (e) {
      log(`session_start comfort error: ${e.message}`);
    }
  });
}

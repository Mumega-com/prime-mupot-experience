// seat-identity.ts — shared seat identity resolution (mupot-bridge + per-seat-comfort).
//
// CANONICAL IDENTITY COMES FROM THE BOUND TOKEN, NEVER FROM THE FIRST SLUG MATCH.
//
// Background (mupot#702, duplicate-slug class): agents.slug is UNIQUE(squad_id, slug),
// so the same slug legitimately exists in different squads. resolve_agent(query: slug)
// returns matches in insertion order, and taking `matches[0]` silently picks the wrong
// agent when a seat has a duplicate slug (observed 2026-08-15: cyrus-prime resolved to
// 71f7006d… in squad-core while the token is welded to 5498e2bb… in hadi-mac). That
// corrupts the spool directory, board-task assignee filter, and check-in identity.
//
// The token IS the identity: `status` and `boot_context` both return the welded
// `bound_agent_id` for an agent-bound token. Resolve that FIRST; use slug matches only
// as display-label enrichment, and refuse when a slug match disagrees with the bound id.
//@ts-nocheck

import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const HOME = homedir();
export const AGENTS_DIR = join(HOME, ".fleet", "agents");
export const SESSIONS_DIR = join(HOME, ".prime", "agent", "sessions");

/** Derive the seat slug from the session cwd (`/agents/<seat>`), with a
 *  recency fallback over recent session files. Same logic both extensions used;
 *  hoisted here so identity rules live in ONE place. */
export function seatFromCwd(ctx, sessionsDir = SESSIONS_DIR) {
  try {
    const file = ctx?.sessionManager?.getSessionFile?.();
    if (file) {
      const first = JSON.parse(readFileSync(file, "utf8").split("\n")[0]);
      const m = (first?.cwd || "").match(/agents\/([a-z0-9_-]+)$/);
      if (m) return m[1];
    }
  } catch {}
  try {
    const fs = readdirSync(sessionsDir);
    const byTime = fs.map(n => join(sessionsDir, n)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    for (const file of byTime.slice(0, 8)) {
      const first = JSON.parse(readFileSync(file, "utf8").split("\n")[0]);
      const m = (first?.cwd || "").match(/agents\/([a-z0-9_-]+)$/);
      if (m) return m[1];
    }
  } catch {}
  return undefined;
}

/** AGENT-BOUND token ONLY (never the operator/owner token — privilege-escalation
 *  foot-gun, gate finding 3). Fail-closed: no token file → undefined. */
export function readAgentBoundToken(seat, agentsDir = AGENTS_DIR) {
  try {
    const t = readFileSync(join(agentsDir, `${seat}-agent-bound.token`), "utf8").trim();
    return t || undefined;
  } catch { return undefined; }
}

/**
 * Resolve the canonical identity for a seat from its AGENT-BOUND token.
 *
 * @param {object} opts
 * @param {string} opts.seat        seat slug
 * @param {string} opts.token       agent-bound mupot token
 * @param {(token: string, tool: string, args?: object) => Promise<string>} opts.mupotCall
 *        returns the MCP result text (JSON string), same contract as the extensions' mupotCall
 * @returns {Promise<{ seat: string, agentId: string, slug?: string, squadId?: string } | null>}
 *          null = no bound identity (fail-closed, bridge must stay inert)
 */
export async function resolveSeatIdentity({ seat, token, mupotCall }) {
  if (!seat || !token) return null;

  // 1) bound_agent_id from status — the token weld, the canonical id.
  let agentId = null;
  try {
    const txt = await mupotCall(token, "status", {});
    const parsed = JSON.parse(txt);
    const bound = parsed?.result?.bound_agent_id;
    if (typeof bound === "string" && bound) agentId = bound;
  } catch {}

  // 2) boot_context fallback — same weld, alternate tool (identity_status: minted).
  if (!agentId) {
    try {
      const txt = await mupotCall(token, "boot_context", {});
      const parsed = JSON.parse(txt);
      const bound = parsed?.result?.bound_agent_id;
      if (typeof bound === "string" && bound) agentId = bound;
    } catch {}
  }

  if (!agentId) return null; // fail-closed: no bound identity → inert

  // 3) orient enrichment (display only): canonical agent row + squad from the
  //    basin-drop packet. NEVER used to pick the id — only to label it, and only
  //    when the packet's agent id AGREEES with the bound id.
  let slug, squadId;
  try {
    const txt = await mupotCall(token, "orient", {});
    const parsed = JSON.parse(txt);
    const packet = parsed?.result?.packet;
    if (packet?.agent?.id === agentId) {
      slug = packet.agent.slug || undefined;
      squadId = packet.squad?.id || undefined;
    }
  } catch {}

  return { seat, agentId, slug, squadId };
}

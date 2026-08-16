// seat-identity.test.ts — bound-token-first identity + fail-closed + portability.
//
// Regression for the duplicate-cyrus-prime bug (observed 2026-08-15): the bridge
// resolved agent id via resolve_agent(query: seat).matches[0], which picked
// 71f7006d… (squad-core) while the token is welded to 5498e2bb… (hadi-mac).
// Canonical identity must come from the BOUND TOKEN (status/boot_context).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { resolveSeatIdentity, readAgentBoundToken, seatFromCwd, AGENTS_DIR, SESSIONS_DIR } from "../extensions/lib/seat-identity.ts";

const BOUND = "5498e2bb-c67f-40dc-87cb-1c7f7be360f2";        // hadi-mac cyrus-prime (token weld)
const WRONG = "71f7006d-d9dd-4214-ba38-c9c1f6c356f1";        // squad-core cyrus-prime (matches[0] trap)
const SQUAD = "3674d955-067f-4821-86a0-c2fa03e30ff9";        // hadi-mac

const STATUS_BOUND = JSON.stringify({
  ok: true, tool: "status",
  result: { member_id: "m1", bound_agent_id: BOUND,
            capabilities: [{ scope_type: "squad", scope_id: SQUAD, capability: "member" }] },
});

const ORIENT_BOUND = JSON.stringify({
  ok: true, tool: "orient",
  result: { packet: { agent: { id: BOUND, slug: "cyrus-prime", name: "cyrus-prime" },
                      squad: { id: SQUAD, name: "hadi-mac" } } },
});

// A resolve_agent response that mimics the live duplicate-slug shape: the WRONG id
// (squad-core) is matches[0]. The old code took matches[0]; the new code never calls it.
const RESOLVE_DUP = JSON.stringify({
  ok: true, tool: "resolve_agent",
  result: { matches: [
    { id: WRONG, slug: "cyrus-prime", squad_id: "squad-core" },
    { id: BOUND, slug: "cyrus-prime", squad_id: SQUAD },
  ] },
});

function mupotCallFactory(handlers) {
  const calls = [];
  return {
    calls,
    fn: async (token, tool, args) => {
      calls.push({ token, tool, args });
      const h = handlers[tool];
      if (!h) throw new Error(`unexpected tool: ${tool}`);
      return h(token, args);
    },
  };
}

test("duplicate-slug regression: identity comes from bound token, NOT matches[0]", async () => {
  const { fn, calls } = mupotCallFactory({
    status: () => STATUS_BOUND,
    orient: () => ORIENT_BOUND,
    resolve_agent: () => RESOLVE_DUP, // would be the trap if called
  });
  const id = await resolveSeatIdentity({ seat: "cyrus", token: "tok", mupotCall: fn });
  assert.ok(id, "identity must resolve");
  assert.equal(id.agentId, BOUND, "agentId must be the token-welded id, not matches[0]");
  assert.equal(id.squadId, SQUAD);
  assert.equal(id.slug, "cyrus-prime");
  // The canonical path must NEVER select identity via resolve_agent.
  assert.ok(!calls.some((c) => c.tool === "resolve_agent"), "resolve_agent must not be used for identity");
});

test("boot_context fallback when status has no bound id", async () => {
  const { fn } = mupotCallFactory({
    status: () => JSON.stringify({ ok: true, tool: "status", result: {} }),
    boot_context: () => JSON.stringify({ ok: true, tool: "boot_context", result: { bound_agent_id: BOUND } }),
    orient: () => ORIENT_BOUND,
  });
  const id = await resolveSeatIdentity({ seat: "cyrus", token: "tok", mupotCall: fn });
  assert.equal(id.agentId, BOUND);
});

test("fail-closed: no seat/token -> null; unbound token -> null (inert bridge)", async () => {
  assert.equal(await resolveSeatIdentity({ seat: "", token: "tok", mupotCall: async () => "{}" }), null);
  assert.equal(await resolveSeatIdentity({ seat: "cyrus", token: "", mupotCall: async () => "{}" }), null);
  const { fn } = mupotCallFactory({
    status: () => JSON.stringify({ ok: true, tool: "status", result: {} }),
    boot_context: () => JSON.stringify({ ok: true, tool: "boot_context", result: {} }),
  });
  assert.equal(await resolveSeatIdentity({ seat: "cyrus", token: "tok", mupotCall: fn }), null);
});

test("transport failure is fail-closed (null), never a wrong id", async () => {
  const { fn } = mupotCallFactory({ status: () => { throw new Error("network down"); } });
  assert.equal(await resolveSeatIdentity({ seat: "cyrus", token: "tok", mupotCall: fn }), null);
});

test("readAgentBoundToken: reads <seat>-agent-bound.token, 0600-style path, missing -> undefined", () => {
  const dir = mkdtempSync(join(tmpdir(), "seat-ident-"));
  try {
    writeFileSync(join(dir, "cyrus-agent-bound.token"), "mupot_test_token\n");
    assert.equal(readAgentBoundToken("cyrus", dir), "mupot_test_token");
    assert.equal(readAgentBoundToken("missing", dir), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("macOS homedir portability: default dirs derive from homedir(), not /home/mumega", () => {
  assert.equal(AGENTS_DIR, join(homedir(), ".fleet", "agents"));
  assert.equal(SESSIONS_DIR, join(homedir(), ".prime", "agent", "sessions"));
  assert.ok(!AGENTS_DIR.includes("/home/mumega"), "no hardcoded /home/mumega in AGENTS_DIR");
  assert.ok(!SESSIONS_DIR.includes("/home/mumega"), "no hardcoded /home/mumega in SESSIONS_DIR");
});

test("seatFromCwd derives seat from session cwd agents/<seat> (injectable dir)", () => {
  const dir = mkdtempSync(join(tmpdir(), "seat-sessions-"));
  try {
    // A session file whose first line carries cwd /agents/cyrus -> seat "cyrus".
    const sessionFile = join(dir, "s1.jsonl");
    writeFileSync(sessionFile, JSON.stringify({ cwd: "/Users/hadi/agents/cyrus" }) + "\n");
    const ctx = { sessionManager: { getSessionFile: () => sessionFile } };
    assert.equal(seatFromCwd(ctx, dir), "cyrus");
    // Empty dir + no session file -> undefined (fail-soft, never throws).
    const empty = mkdtempSync(join(tmpdir(), "seat-empty-"));
    try {
      assert.equal(seatFromCwd({ sessionManager: { getSessionFile: () => null } }, empty), undefined);
    } finally { rmSync(empty, { recursive: true, force: true }); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

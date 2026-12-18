// Mock-Studio integration tests for Studio, SyncEngine, and MCP tools (no live Roblox Studio needed).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Studio } from "../src/studio.js";
import { SyncEngine } from "../src/sync/engine.js";
import { buildTools, passthrough } from "../src/tools.js";
import { fnv } from "../src/luau.js";
import type { ToolResult, Upstream } from "../src/upstream.js";

interface MockScript {
  segs: string[];
  cls: "Script" | "LocalScript" | "ModuleScript";
  rc?: string;
  src: string;
}

class MockUpstream {
  resetListeners = new Set<() => void>();
  scripts = new Map<string, MockScript>();
  mode = "Edit";
  available: string[] = ["Edit"];
  logs: Record<string, { m: string; t: string; ts: number }[]> = { Edit: [], Server: [], Client: [] };
  pushBatches: any[][] = [];
  calls: { name: string; args: Record<string, unknown> }[] = [];
  playBootPolls = 0;
  untilCounter = 0;

  onReset(fn: () => void) {
    this.resetListeners.add(fn);
    return () => this.resetListeners.delete(fn);
  }
  triggerReset() {
    for (const fn of this.resetListeners) fn();
  }

  addScript(segs: string[], cls: MockScript["cls"], src: string, rc?: string) {
    this.scripts.set(segs.join("\u0000"), { segs, cls, rc, src });
  }

  async call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    this.calls.push({ name, args });
    const ok = (text: string): ToolResult => ({ content: [{ type: "text", text }] });

    if (name === "list_roblox_studios") {
      return ok(JSON.stringify({ studios: [{ id: "st-1", name: "DemoPlace" }] }));
    }
    if (name === "get_studio_state") {
      // Simulate Client datamodel finishing boot AFTER Server on playtest!
      if (this.mode === "Play") {
        this.playBootPolls++;
        if (this.playBootPolls >= 2 && !this.available.includes("Client")) {
          this.available = ["Server", "Client"];
        }
      }
      return ok(`- Current Studio Mode: ${this.mode}\n- Available DataModels: ${this.available.join(", ")}`);
    }
    if (name === "start_stop_play") {
      if (args.is_start) {
        this.mode = "Play";
        this.playBootPolls = 0;
        this.available = ["Server"]; // Client not ready yet!
      } else {
        this.mode = "Edit";
        this.available = ["Edit"];
      }
      return ok("ok");
    }
    if (name === "execute_luau") {
      const code = String(args.code ?? "");
      const dm = String(args.datamodel_type ?? "Edit");
      const wrapRes = (result: unknown, isOk = true, error?: string) =>
        ok(JSON.stringify({ ok: isOk, ms: 2, output: [], dropped: 0, ...(isOk ? { result } : { error }) }));

      // Extract inline DATA JSON if present.
      let data: any = undefined;
      const dmMatch = code.match(/local DATA = __HS:JSONDecode\(\[=*\[(.*?)\]=*\]\)/);
      if (dmMatch) data = JSON.parse(dmMatch[1]);

      // LogService history
      if (code.includes("GetLogHistory")) {
        return wrapRes(JSON.stringify(this.logs[dm] ?? []));
      }
      // Sync list scripts
      if (code.includes("h = __fnv(__src(s))")) {
        const list = [...this.scripts.values()].map((s) => ({ s: s.segs, c: s.cls, rc: s.rc, h: fnv(s.src) }));
        return wrapRes(JSON.stringify(list));
      }
      // Sync fetch scripts
      if (code.includes("for i, segs in DATA do local s = __find(segs)")) {
        const out = (data as string[][]).map((segs) => this.scripts.get(segs.join("\u0000"))?.src ?? false);
        return wrapRes(out);
      }
      // Sync push / script_write
      if (code.includes("for i, it in DATA do") && code.includes("it.del")) {
        this.pushBatches.push(data);
        const res = (data as any[]).map((it) => {
          const k = (it.s as string[]).join("\u0000");
          const existing = this.scripts.get(k);
          if (it.del) {
            if (existing) { this.scripts.delete(k); return { st: "deleted" }; }
            return { st: "missing" };
          }
          if (!existing && it.create) {
            this.scripts.set(k, { segs: it.s, cls: it.cls, rc: it.rc, src: it.src });
            return { st: "created", h: fnv(it.src) };
          }
          if (!existing) return { st: "missing" };
          const cur = fnv(existing.src);
          if (it.base && !it.force && cur !== it.base && cur !== it.h) {
            return { st: "conflict", h: cur };
          }
          existing.src = it.src;
          return { st: "ok", h: fnv(it.src) };
        });
        return wrapRes(res);
      }
      // script_check
      if (code.includes("local syntaxErrs, scripts, checked =")) {
        const pre = (data?.pre ?? []) as string[][];
        const full = !!data?.full;
        const scripts: any[] = [];
        let checked = 0;
        for (const s of this.scripts.values()) {
          const okp = !pre.length || pre.some((p) => p.every((v, idx) => s.segs[idx] === v));
          if (okp) checked++;
          if (full) scripts.push({ segs: s.segs, cls: s.cls, rc: s.rc, source: s.src });
        }
        return wrapRes(JSON.stringify({ syntax: [], checked, scripts }));
      }
      // script_edit read
      if (code.includes('s:IsA("LuaSourceContainer")') && code.includes("return __src(s)")) {
        const s = this.scripts.get((data as string[]).join("\u0000"));
        if (!s) return wrapRes(undefined, false, "not found");
        return wrapRes(s.src);
      }
      // script_edit write
      if (code.includes("__setsrc(s, DATA.src)") && code.includes("__syntax(")) {
        const s = this.scripts.get((data.s as string[]).join("\u0000"));
        if (!s) return wrapRes(undefined, false, "not found");
        s.src = data.src;
        const hasSynErr = data.src.includes("SYNTAX_BROKEN");
        return wrapRes({ ok: !hasSynErr, err: hasSynErr ? "line 1: expected identifier" : undefined });
      }
      // playtest until_code probe
      if (code.includes("UNTIL_PROBE")) {
        this.untilCounter++;
        return wrapRes(this.untilCounter >= 2 ? "ready" : false);
      }
      return wrapRes(true);
    }
    if (name === "custom_studio_tool") {
      return ok(`ran ${name} on ${args.datamodel_type}`);
    }
    throw new Error(`Unexpected mock tool: ${name}`);
  }
}

test("SyncEngine pull, diff, .rbxsyncignore, parent-before-child ordering, and conflict handling", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rbx-plus-sync-"));
  try {
    const up = new MockUpstream();
    up.addScript(["ServerScriptService", "Main"], "Script", "print('v1')\n");
    up.addScript(["ReplicatedStorage", "Packages", "Lib"], "ModuleScript", "return 1\n");

    const studio = new Studio(up as unknown as Upstream);
    const sync = new SyncEngine(studio);

    // Create .rbxsyncignore BEFORE pull
    fs.writeFileSync(path.join(tmp, ".rbxsyncignore"), "ReplicatedStorage/Packages\n");

    const pull1 = await sync.pull({ dir: tmp });
    assert.equal(pull1.changed, 1);
    assert.equal(fs.existsSync(path.join(tmp, "ServerScriptService/Main.server.luau")), true);
    assert.equal(fs.existsSync(path.join(tmp, "ReplicatedStorage/Packages/Lib.luau")), false);

    // Ignored local file should NOT be pushed or reported in sync_status!
    fs.mkdirSync(path.join(tmp, "ReplicatedStorage/Packages"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "ReplicatedStorage/Packages/LocalOnly.luau"), "return 99\n");
    const st = await sync.status({ dir: tmp });
    assert.match(st, /Everything in sync/);

    // Edit Main locally and verify sync_diff shows unified diff
    const mainFile = path.join(tmp, "ServerScriptService/Main.server.luau");
    fs.writeFileSync(mainFile, "print('v2')\n");
    const diffOut = await sync.diff({ dir: tmp });
    assert.match(diffOut, /-print\('v1'\)/);
    assert.match(diffOut, /\+print\('v2'\)/);

    // Create nested new container script + child script together: init MUST be pushed BEFORE child!
    fs.mkdirSync(path.join(tmp, "ServerScriptService/Combat"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "ServerScriptService/Combat/Damage.luau"), "return 10\n");
    fs.writeFileSync(path.join(tmp, "ServerScriptService/Combat/init.server.luau"), "print('combat')\n");

    const push1 = await sync.push({ dir: tmp });
    assert.equal(push1.changed, 3);
    const batch = up.pushBatches[0];
    const combatIdx = batch.findIndex((x) => x.s.join("/") === "ServerScriptService/Combat");
    const damageIdx = batch.findIndex((x) => x.s.join("/") === "ServerScriptService/Combat/Damage");
    assert.ok(combatIdx !== -1 && damageIdx !== -1 && combatIdx < damageIdx, "init container must be created before child");
    assert.equal(up.scripts.has("ReplicatedStorage\u0000Packages\u0000LocalOnly"), false, "ignored file must not be pushed");

    // 3-way conflict: modify both Studio and local
    up.scripts.get("ServerScriptService\u0000Main")!.src = "print('studio-v3')\n";
    fs.writeFileSync(mainFile, "print('local-v3')\n");
    const pushConflict = await sync.push({ dir: tmp });
    assert.deepEqual(pushConflict.conflicts, ["ServerScriptService/Main.server.luau"]);
    const pullConflict = await sync.pull({ dir: tmp });
    assert.deepEqual(pullConflict.conflicts, ["ServerScriptService/Main.server.luau"]);
    assert.equal(fs.readFileSync(mainFile + ".studio", "utf8"), "print('studio-v3')\n");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Tools: annotations, script_check cross-service scoping, script_edit syntax feedback, and passthrough", async () => {
  const up = new MockUpstream();
  up.addScript(["ServerScriptService", "Main"], "Script", 'local U = require(game:GetService("ReplicatedStorage").Utils)\nreturn U\n');
  up.addScript(["ReplicatedStorage", "Utils"], "ModuleScript", "return { ok = true }\n");

  const studio = new Studio(up as unknown as Upstream);
  const sync = new SyncEngine(studio);
  const tools = buildTools(studio, sync);
  const byName = (n: string) => tools.find((t) => t.name === n)!;

  // Verify MCP annotations
  assert.equal(byName("studio_status").annotations?.readOnlyHint, true);
  assert.equal(byName("sync_diff").annotations?.readOnlyHint, true);
  assert.equal(byName("script_check").annotations?.readOnlyHint, true);
  assert.equal(byName("luau_run").annotations?.readOnlyHint, false);

  // Scoped script_check resolves ReplicatedStorage.Utils without false broken-require
  const checkFull = String(await byName("script_check").handler({ paths: ["ServerScriptService"] }));
  assert.match(checkFull, /All 1 script\(s\) compile cleanly/);
  assert.doesNotMatch(checkFull, /broken-require/);

  // Syntax-only script_check shows accurate count (previously showed 0!)
  const checkSyn = String(await byName("script_check").handler({ mode: "syntax" }));
  assert.match(checkSyn, /All 2 script\(s\) compile cleanly/);

  // script_edit reports syntax warnings immediately
  const editRes = String(await byName("script_edit").handler({
    path: "ReplicatedStorage.Utils",
    edits: [{ old: "ok = true", new: "SYNTAX_BROKEN" }],
  }));
  assert.match(editRes, /⚠ Syntax error: line 1: expected identifier/);

  // passthrough injects datamodel_type and strips studio_id
  const pt = passthrough(
    { name: "custom_studio_tool", description: "Does thing. Needs studio_id.", inputSchema: { type: "object", properties: { studio_id: { type: "string" }, datamodel_type: { type: "string" } }, required: ["studio_id", "datamodel_type"] } },
    studio,
  );
  assert.equal(pt.inputSchema.properties.studio_id, undefined);
  assert.deepEqual(pt.inputSchema.required, []);
  const ptRes = await pt.handler({});
  assert.equal((ptRes as ToolResult).content[0].text, "ran custom_studio_tool on Edit");

  // Studio cache resets on upstream disconnect
  await studio.list();
  const countBefore = up.calls.filter((c) => c.name === "list_roblox_studios").length;
  up.triggerReset();
  await studio.list();
  const countAfter = up.calls.filter((c) => c.name === "list_roblox_studios").length;
  assert.equal(countAfter, countBefore + 1);
});

test("playtest collects late-booting Client logs, supports until_code, and honors fail_on_warn", async () => {
  const up = new MockUpstream();
  up.logs.Server = [{ m: "Server booted", t: "MessageOutput", ts: 10 }];
  up.logs.Client = [
    { m: "Plugin oops", t: "MessageError", ts: 11 },
    { m: "Stack Begin", t: "MessageInfo", ts: 11 },
    { m: "Script 'cloud_999.Init', Line 1", t: "MessageInfo", ts: 11 },
    { m: "Stack End", t: "MessageInfo", ts: 11 },
    { m: "Client warning!", t: "MessageWarning", ts: 12 },
  ];

  const studio = new Studio(up as unknown as Upstream);
  const sync = new SyncEngine(studio);
  const playtest = buildTools(studio, sync).find((t) => t.name === "playtest")!;

  const res = String(await playtest.handler({
    until_code: "return UNTIL_PROBE",
    duration_s: 5,
    fail_on_warn: true,
  }));
  assert.match(res, /✘ FAIL/);
  assert.match(res, /until_code matched/);
  assert.match(res, /\[Server\] Server booted/);
  assert.match(res, /\[Client\] \[W\] Client warning!/);
  assert.match(res, /\+1 from Studio plugins, ignored/);
  assert.equal(up.mode, "Edit", "playtest must stop after finishing");
});

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { longString, jsonExpr, fnv, cleanError, splitPath, wrap, VALUE_LUA } from "../src/luau.js";
import { encodeSeg, decodeSeg, mapScripts, fileToTarget, underPrefix, isIgnored } from "../src/sync/mapping.js";
import { decidePull, parseRunContextHint } from "../src/sync/engine.js";
import { unifiedDiff } from "../src/sync/diff.js";
import { buildSourcemap } from "../src/sync/sourcemap.js";
import { diffConsole, formatConsole, stripPluginNoise, compileFilter } from "../src/console.js";
import { parseState } from "../src/studio.js";
import { removeTomlTable, tomlString, upsertMcpJson } from "../src/cli.js";
import { analyzeScripts, stripComments, resolveInstanceExpr } from "../src/analysis.js";

/** Minimal Lua long-string parser to check round-trips. */
function parseLong(lit: string): string {
  const m = lit.match(/^\[(=*)\[/)!;
  const close = "]" + m[1] + "]";
  let body = lit.slice(m[0].length);
  if (body.startsWith("\n")) body = body.slice(1);
  const end = body.indexOf(close);
  assert.equal(end, body.length - close.length, "closing bracket must be the last one");
  return body.slice(0, end);
}

test("longString round-trips tricky content", () => {
  for (const s of ["", "a", "]]", "x]", "]=]", "a]==]b]]", "\nlead", "[[nested]]", '["a","b"]', "é]"]) assert.equal(parseLong(longString(s)), s, JSON.stringify(s));
});

test("jsonExpr is single-line safe and preserves JSON", () => {
  const expr = jsonExpr({ msg: "hello\nworld", arr: [1, 2], tricky: "]]]=]" });
  assert.equal(expr.includes("\n"), false);
  assert.match(expr, /^__HS:JSONDecode\(\[=*\[.*\]=*\]\)$/);
});

test("fnv matches known FNV-1a values with length prefix", () => {
  assert.equal(fnv(""), "0:811c9dc5");
  assert.equal(fnv("a"), "1:e40c292c");
  assert.equal(fnv("é").split(":")[0], "2");
});

test("cleanError strips plugin noise and maps lines", () => {
  assert.equal(cleanError("sabuiltin_Assistant.rbxm.X.ExecuteLuauTool:125: sabuiltin_Y.CommandExecution:54: AssistantCommand:1: boom"), "line 1: boom");
  assert.equal(cleanError("sabuiltin_A.Tool:125: sabuiltin_B.Cmd:54: Failed to parse command code"), "Failed to parse command code");
  assert.equal(cleanError("not found: 'X' under game\nAssistantCommand:1 function __need\nAssistantCommand:5"), "not found: 'X' under game");
  assert.equal(cleanError("AssistantCommand:3: bad\nAssistantCommand:3 function foo"), "line 3: bad\nline 3: function foo");
});

test("splitPath", () => {
  assert.deepEqual(splitPath("game.Workspace.A"), ["Workspace", "A"]);
  assert.deepEqual(splitPath("ServerScriptService/My.Script"), ["ServerScriptService", "My.Script"]);
  assert.deepEqual(splitPath("game"), []);
});

test("wrap keeps user code on line 1 even with header, record, and captureLogs", () => {
  const w = wrap("return 1", { lib: true, header: `local ARGS = ${jsonExpr({ a: 1 })}`, record: "test", captureLogs: true });
  assert.equal(w.split("\n")[0].endsWith("local function __user(...) return 1"), true);
  assert.match(w, /TryBeginRecording/);
  assert.match(w, /GetLogHistory/);
});

test("VALUE_LUA guards Font.fromEnum inside pcall and strips Enum. prefix", () => {
  assert.match(VALUE_LUA, /pcall\(function\(\) return Font\.fromEnum\(Enum\.Font\[v\]\) end\)/);
  assert.match(VALUE_LUA, /string\.gsub\(v\.Enum, "\^Enum%."/);
  assert.match(VALUE_LUA, /CFrame\.lookAt/);
  assert.match(VALUE_LUA, /inst:PivotTo/);
  assert.match(VALUE_LUA, /inst:ScaleTo/);
});

test("segment encoding is reversible and filesystem-safe", () => {
  for (const n of ["a:b", "CON", "init", "x.", "50%", "a/b\\c", "normal", "con.txt"]) {
    const e = encodeSeg(n);
    assert.doesNotMatch(e, /[<>:"/\\|?*]|[. ]$/);
    assert.equal(decodeSeg(e), n);
  }
});

test("mapScripts: suffixes, init containers, case collisions", () => {
  const m = mapScripts([
    { segs: ["ServerScriptService", "Main"], cls: "Script", hash: "1" },
    { segs: ["ServerScriptService", "Main", "Helper"], cls: "ModuleScript", hash: "2" },
    { segs: ["StarterPlayer", "StarterPlayerScripts", "Client"], cls: "LocalScript", hash: "3" },
    { segs: ["Workspace", "RC"], cls: "Script", rc: "Client", hash: "4" },
    { segs: ["ReplicatedStorage", "Foo"], cls: "ModuleScript", hash: "5" },
    { segs: ["ReplicatedStorage", "foo"], cls: "ModuleScript", hash: "6" },
  ]);
  assert.deepEqual([...m.keys()], [
    "ServerScriptService/Main/init.server.luau",
    "ServerScriptService/Main/Helper.luau",
    "StarterPlayer/StarterPlayerScripts/Client.client.luau",
    "Workspace/RC.client.luau",
    "ReplicatedStorage/Foo.luau",
    "ReplicatedStorage/foo~c2.luau",
  ]);
});

test("fileToTarget", () => {
  assert.deepEqual(fileToTarget("ServerScriptService/A.server.luau"), { segs: ["ServerScriptService", "A"], cls: "Script" });
  assert.deepEqual(fileToTarget("StarterGui/X/init.client.luau"), { segs: ["StarterGui", "X"], cls: "LocalScript" });
  assert.deepEqual(fileToTarget("ReplicatedStorage/a%3Ab.lua"), { segs: ["ReplicatedStorage", "a:b"], cls: "ModuleScript" });
  assert.equal(fileToTarget("Top.luau"), undefined);
});

test("underPrefix ignores ~N suffixes", () => {
  assert.equal(underPrefix(["A", "B~2", "C"], [["A", "B"]]), true);
  assert.equal(underPrefix(["A", "X"], [["A", "B"]]), false);
  assert.equal(underPrefix(["A"], undefined), true);
});

test("decidePull 3-way logic", () => {
  assert.equal(decidePull(undefined, undefined, "s"), "write");
  assert.equal(decidePull("s", "b", "s"), "same");
  assert.equal(decidePull("b", "b", "s"), "write");
  assert.equal(decidePull("l", "b", "b"), "keep-local");
  assert.equal(decidePull("l", "b", "s"), "conflict");
  assert.equal(decidePull("l", "b", "s", true), "write");
});

test("unifiedDiff produces accurate hunks", () => {
  assert.equal(unifiedDiff("a", "b", "x\ny\n", "x\ny\n"), "");
  const d = unifiedDiff("studio/Foo.luau", "local/Foo.luau", "line1\nold\nline3", "line1\nnew\nline3");
  assert.match(d, /^--- studio\/Foo\.luau/m);
  assert.match(d, /^\+\+\+ local\/Foo\.luau/m);
  assert.match(d, /^-old$/m);
  assert.match(d, /^\+new$/m);
});

test("diffConsole returns only new entries, survives ring rotation", () => {
  const e = (i: number) => ({ m: "m" + i, t: "MessageOutput", ts: i });
  const h1 = [e(1), e(2), e(3)];
  const r1 = diffConsole(h1);
  assert.equal(r1.entries.length, 3);
  const r2 = diffConsole([...h1, e(4)], r1.cursor);
  assert.deepEqual(r2.entries.map((x) => x.m), ["m4"]);
  const r3 = diffConsole([e(3), e(4), e(5)], r2.cursor); // oldest dropped
  assert.deepEqual(r3.entries.map((x) => x.m), ["m5"]);
});

test("formatConsole levels, filters, and invalid regex fallback", () => {
  const es = [{ m: "a", t: "MessageOutput", ts: 1 }, { m: "warn [b", t: "MessageWarning", ts: 2 }, { m: "err c", t: "MessageError", ts: 3 }];
  assert.equal(formatConsole(es, { level: "warn" }), "[W] warn [b\n[E] err c");
  assert.equal(formatConsole(es, { filter: "/^err/" }), "[E] err c");
  assert.equal(formatConsole(es, { tail: 1 }), "… 2 earlier line(s) omitted\n[E] err c");
  assert.ok(compileFilter("/[unclosed/") instanceof RegExp);
});

test("parseState", () => {
  const s = parseState("- Current Studio Mode: Play\n- Available DataModels: Client, Server\n- Focused DataModel in the viewport: Client");
  assert.equal(s.mode, "Play");
  assert.deepEqual(s.available, ["Client", "Server"]);
});

test("removeTomlTable", () => {
  const t = "a = 1\n[mcp_servers.x]\ncommand = 'y'\n[mcp_servers.x.env]\nK = 1\n[other]\nb = 2\n";
  assert.equal(removeTomlTable(t, "mcp_servers.x"), "a = 1\n[other]\nb = 2\n");
});

test("tomlString safely quotes paths with or without single quotes", () => {
  assert.equal(tomlString("C:\\Users\\a\\node.exe"), "'C:\\Users\\a\\node.exe'");
  assert.equal(tomlString("C:\\Users\\O'Brien\\node.exe"), '"C:\\\\Users\\\\O\'Brien\\\\node.exe"');
});

test("upsertMcpJson writes mcpServers and VS Code servers cleanly", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rbx-plus-cli-"));
  try {
    const f1 = path.join(tmp, "mcp_config.json");
    upsertMcpJson(f1, "roblox-plus", "node", ["/x/index.js"]);
    const d1 = JSON.parse(fs.readFileSync(f1, "utf8"));
    assert.deepEqual(d1.mcpServers["roblox-plus"], { command: "node", args: ["/x/index.js"] });

    const f2 = path.join(tmp, "vscode.json");
    upsertMcpJson(f2, "roblox-plus", "node", ["/x/index.js"], "servers");
    const d2 = JSON.parse(fs.readFileSync(f2, "utf8"));
    assert.deepEqual(d2.servers["roblox-plus"], { type: "stdio", command: "node", args: ["/x/index.js"] });

    // Empty existing JSON file should not throw
    const f3 = path.join(tmp, "empty.json");
    fs.writeFileSync(f3, "   \n");
    upsertMcpJson(f3, "roblox-plus", "node", ["/x/index.js"]);
    const d3 = JSON.parse(fs.readFileSync(f3, "utf8"));
    assert.deepEqual(d3.mcpServers["roblox-plus"], { command: "node", args: ["/x/index.js"] });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("stripPluginNoise removes plugin errors and stacks, keeps game errors", () => {
  const es = [
    { m: "Plugin error", t: "MessageError", ts: 1 },
    { m: "Stack Begin", t: "MessageInfo", ts: 1 },
    { m: "Script 'cloud_12345.Main', Line 10", t: "MessageInfo", ts: 1 },
    { m: "Stack End", t: "MessageInfo", ts: 1 },
    { m: "Game broke", t: "MessageError", ts: 2, src: "Client" },
  ];
  const { clean, ignored } = stripPluginNoise(es);
  assert.equal(ignored, 1);
  assert.equal(clean.length, 1);
  assert.equal(formatConsole(clean), "[Client] [E] Game broke");
});

test("isIgnored matches .rbxsyncignore patterns at root and nested depths", () => {
  const pats = ["# comment", "ReplicatedStorage/Packages", "**/Vendor/**", "*.spec"];
  assert.equal(isIgnored(["ReplicatedStorage", "Packages", "Roact"], pats), true);
  assert.equal(isIgnored(["ServerScriptService", "Vendor", "Lib"], pats), true);
  assert.equal(isIgnored(["Vendor", "Lib"], pats), true);
  assert.equal(isIgnored(["ReplicatedStorage", "Shared", "Math.spec"], pats), true);
  assert.equal(isIgnored(["ServerScriptService", "Main"], pats), false);
});

test("parseRunContextHint detects header directive", () => {
  assert.equal(parseRunContextHint("--!runcontext client\nprint(1)"), "Client");
  assert.equal(parseRunContextHint("-- !runcontext server\nprint(1)"), "Server");
  assert.equal(parseRunContextHint("print(1)"), undefined);
});

test("buildSourcemap attaches filePaths to Rojo tree", () => {
  const sm = buildSourcemap(
    "TestPlace",
    [
      {
        name: "ServerScriptService",
        seg: "ServerScriptService",
        className: "ServerScriptService",
        children: [{ name: "Main", seg: "Main", className: "Script" }],
      },
    ],
    new Map([["ServerScriptService\u0000Main", "ServerScriptService/Main.server.luau"]]),
    "roblox-src",
  );
  assert.equal(sm.name, "TestPlace");
  assert.equal(sm.className, "DataModel");
  assert.deepEqual(sm.children?.[0].children?.[0].filePaths, ["roblox-src/ServerScriptService/Main.server.luau"]);
});

test("stripComments preserves strings containing -- and keeps exact line counts", () => {
  const src = [
    'local url = "https://example.com -- keep me" -- strip me',
    "local multi = [[ -- keep in long string ]]",
    "--[[ block\ncomment ]]",
    'local x = game:GetService("Players")',
  ].join("\n");
  const stripped = stripComments(src);
  assert.equal(stripped.split("\n").length, src.split("\n").length);
  assert.match(stripped, /https:\/\/example\.com -- keep me/);
  assert.doesNotMatch(stripped, /strip me/);
  assert.match(stripped, /keep in long string/);
  assert.doesNotMatch(stripped, /block/);
});

test("resolveInstanceExpr handles WaitForChild, aliases, GetService, and string requires", () => {
  const aliases = new Map([["RS", ["ReplicatedStorage"]], ["Mods", ["ReplicatedStorage", "Modules"]]]);
  assert.deepEqual(resolveInstanceExpr(["ServerScriptService", "Main"], 'game:GetService("ReplicatedStorage").A'), ["ReplicatedStorage", "A"]);
  assert.deepEqual(resolveInstanceExpr(["ServerScriptService", "Main"], 'RS:WaitForChild("Shared"):FindFirstChild("Math", 5)', aliases), ["ReplicatedStorage", "Shared", "Math"]);
  assert.deepEqual(resolveInstanceExpr(["ServerScriptService", "Main"], 'Mods["Combat"].Damage', aliases), ["ReplicatedStorage", "Modules", "Combat", "Damage"]);
  assert.deepEqual(resolveInstanceExpr(["ReplicatedStorage", "Shared", "A"], '"./B"'), ["ReplicatedStorage", "Shared", "B"]);
  assert.deepEqual(resolveInstanceExpr(["ReplicatedStorage", "Shared", "A"], '"../Config"'), ["ReplicatedStorage", "Config"]);
  assert.deepEqual(resolveInstanceExpr(["ReplicatedStorage", "Shared", "A"], '"@self/Child"'), ["ReplicatedStorage", "Shared", "A", "Child"]);
});

test("analyzeScripts catches cycles, nested GetService requires, WaitForChild, non-module requires, and boundary leaks", () => {
  const diags = analyzeScripts([
    {
      segs: ["ServerScriptService", "Main"],
      cls: "Script",
      source: [
        'local Rep = game:GetService("ReplicatedStroage")', // typo
        'local RS = game:GetService("ReplicatedStorage")',
        'local A = require(game:GetService("ReplicatedStorage").A)', // valid nested parens!
        'local Missing = require(RS:WaitForChild("DoesNotExist"))', // broken via alias + WaitForChild
        'local BadTarget = require(script.Parent.OtherServer)', // non-ModuleScript!
        'local Asset = require(123456789)', // numeric asset ID ignored
        '-- local Ignored = require(script.Parent.CommentedOut)',
      ].join("\n"),
    },
    {
      segs: ["ServerScriptService", "OtherServer"],
      cls: "Script",
      source: "print('server')",
    },
    {
      segs: ["ServerStorage", "Secret"],
      cls: "ModuleScript",
      source: "return {}",
    },
    {
      segs: ["StarterPlayer", "StarterPlayerScripts", "Client"],
      cls: "LocalScript",
      source: 'local S = require(game:GetService("ServerStorage").Secret)',
    },
    {
      segs: ["ReplicatedStorage", "A"],
      cls: "ModuleScript",
      source: 'local B = require("./B")\nreturn B',
    },
    {
      segs: ["ReplicatedStorage", "B"],
      cls: "ModuleScript",
      source: "local A = require(script.Parent.A)\nreturn A",
    },
  ]);

  const kinds = diags.map((d) => d.kind);
  assert.ok(kinds.includes("bad-service"), "should catch GetService typo");
  assert.ok(kinds.includes("broken-require"), "should catch alias+WaitForChild broken require");
  assert.ok(kinds.includes("non-module-require"), "should catch requiring a Script");
  assert.ok(kinds.includes("boundary-leak"), "should catch LocalScript requiring ServerStorage");
  assert.ok(kinds.includes("cycle"), "should catch string-require + dot-require cycle");
  assert.equal(diags.some((d) => d.message.includes("CommentedOut")), false);
  assert.equal(diags.some((d) => d.message.includes("123456789")), false);
  assert.equal(diags.some((d) => d.kind === "broken-require" && d.message.includes("ReplicatedStorage.A")), false);

  // Scoped analysis should not falsely flag ReplicatedStorage.A as missing when checking only ServerScriptService.Main.
  const scoped = analyzeScripts(
    [
      { segs: ["ServerScriptService", "Main"], cls: "Script", source: 'local A = require(game:GetService("ReplicatedStorage").A)' },
      { segs: ["ReplicatedStorage", "A"], cls: "ModuleScript", source: "return 1" },
    ],
    { scopeKeys: new Set(["ServerScriptService\u0000Main"]) },
  );
  assert.equal(scoped.length, 0);
});

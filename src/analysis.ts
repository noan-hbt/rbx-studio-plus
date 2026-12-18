// Static Luau analysis: comment-safe scanner, require() graph & cycle detection,
// WaitForChild/alias/string-require resolution, server/client boundary checks, GetService validation.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ScriptSource {
  segs: string[];
  cls: string;
  rc?: string;
  source: string;
}

export interface StaticDiagnostic {
  script: string;
  line: number;
  kind: "cycle" | "broken-require" | "non-module-require" | "boundary-leak" | "bad-service";
  message: string;
}

const KNOWN_SERVICES = new Set([
  "Workspace", "Players", "Lighting", "MaterialService", "ReplicatedFirst", "ReplicatedStorage",
  "ServerScriptService", "ServerStorage", "StarterGui", "StarterPack", "StarterPlayer",
  "Teams", "SoundService", "TextChatService", "Chat", "LocalizationService", "TestService",
  "RunService", "UserInputService", "ContextActionService", "TweenService", "HttpService",
  "CollectionService", "PhysicsService", "PathfindingService", "ProximityPromptService",
  "MarketplaceService", "DataStoreService", "MemoryStoreService", "MessagingService",
  "PolicyService", "SocialService", "TeleportService", "BadgeService", "GroupService",
  "InsertService", "AssetService", "AvatarEditorService", "AvatarCreationService",
  "ContentProvider", "Debris", "GuiService", "HapticService", "LogService", "VRService",
  "VoiceChatService", "Selection", "ChangeHistoryService", "ScriptEditorService",
  "StudioService", "CoreGui", "Stats", "NetworkClient", "NetworkServer", "AnalyticsService",
  "RbxAnalyticsService", "ExperienceAuthService", "ExperienceNotificationService",
  "TextService", "AdService", "CaptureService", "CommerceService", "UserService",
  "FriendService", "SharedTableRegistry", "EncodingService", "ScriptContext",
  "KeyframeSequenceProvider", "AnimationClipProvider", "ReflectionService", "GamepadService",
  "VideoCaptureService", "NotificationService", "PermissionsService", "SafetyService",
  "GenerationService", "UGCValidationService", "BrowserService", "DraggerService",
  "TextBoxService", "PublishService", "TouchInputService", "VirtualInputManager",
  "VirtualUser", "GamePassService", "PointsService", "BadgeService", "StarterPlayerScripts",
  "StarterCharacterScripts", "Players",
]);

const SERVER_ONLY_SERVICES = new Set(["ServerScriptService", "ServerStorage"]);
const ROOT_SERVICES = new Set([
  "Workspace", "ReplicatedStorage", "ServerScriptService", "ServerStorage",
  "ReplicatedFirst", "StarterPlayer", "StarterGui", "StarterPack", "Lighting",
  "SoundService", "Teams", "Players",
]);

function lineOf(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (source.charCodeAt(i) === 10) line++;
  return line;
}

/** Match a Luau long-bracket opener `[=*[` at `pos`, returning `=` count or -1. */
function matchLongOpen(src: string, pos: number): number {
  if (src[pos] !== "[") return -1;
  let j = pos + 1;
  while (src[j] === "=") j++;
  if (src[j] === "[") return j - pos - 1;
  return -1;
}

/**
 * Strip Luau line (`--`) and block (`--[=[...]=]`) comments while preserving strings
 * and exact line/character offsets so line numbers stay accurate.
 */
export function stripComments(src: string): string {
  const out: string[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    // Quoted or interpolated string literal
    if (ch === '"' || ch === "'" || ch === "`") {
      const q = ch;
      let j = i + 1;
      while (j < n && src[j] !== q) {
        if (src[j] === "\\") j += 2;
        else j++;
      }
      if (j < n) j++;
      out.push(src.slice(i, j));
      i = j;
      continue;
    }
    // Long-bracket string literal `[=[...]=]`
    if (ch === "[") {
      const eq = matchLongOpen(src, i);
      if (eq >= 0) {
        const close = "]" + "=".repeat(eq) + "]";
        const end = src.indexOf(close, i + eq + 2);
        const j = end === -1 ? n : end + close.length;
        out.push(src.slice(i, j));
        i = j;
        continue;
      }
    }
    // Comment `--...` or `--[=[...]=]`
    if (ch === "-" && src[i + 1] === "-") {
      const eq = matchLongOpen(src, i + 2);
      if (eq >= 0) {
        const close = "]" + "=".repeat(eq) + "]";
        const end = src.indexOf(close, i + 4 + eq);
        const j = end === -1 ? n : end + close.length;
        out.push(src.slice(i, j).replace(/[^\n]/g, " "));
        i = j;
        continue;
      }
      let j = i + 2;
      while (j < n && src[j] !== "\n") j++;
      out.push(" ".repeat(j - i));
      i = j;
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}

/** Extract all `fnName(...)` calls with balanced parentheses, respecting string literals. */
function extractCalls(code: string, fnName: string): { arg: string; index: number }[] {
  const results: { arg: string; index: number }[] = [];
  const re = new RegExp(`\\b${fnName}\\s*\\(`, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    // Skip method definitions like `function foo:require(...)` or member calls `obj.require(...)`
    const before = code.slice(Math.max(0, m.index - 20), m.index);
    if (/(?:function\s+[A-Za-z0-9_.:]*|[.:])\s*$/.test(before)) continue;
    const openIdx = m.index + m[0].length - 1;
    let depth = 1;
    let i = openIdx + 1;
    const n = code.length;
    while (i < n && depth > 0) {
      const ch = code[i];
      if (ch === '"' || ch === "'" || ch === "`") {
        const q = ch;
        i++;
        while (i < n && code[i] !== q) {
          if (code[i] === "\\") i += 2;
          else i++;
        }
        i++;
        continue;
      }
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      i++;
    }
    if (depth === 0) {
      results.push({ arg: code.slice(openIdx + 1, i - 1).trim(), index: m.index });
    }
  }
  return results;
}

/** Parse a chain of `.Child`, `["Child"]`, `:WaitForChild("Child")`, `:FindFirstChild("Child")` onto `base`. */
function parseChain(base: string[], rest: string): string[] | undefined {
  const cur = [...base];
  let s = rest.trim();
  while (s.length) {
    let m: RegExpMatchArray | null;
    if ((m = s.match(/^\.\s*([A-Za-z_][A-Za-z0-9_]*)/))) {
      const seg = m[1];
      if (seg === "Parent") {
        if (!cur.length) return undefined;
        cur.pop();
      } else {
        cur.push(seg);
      }
      s = s.slice(m[0].length).trimStart();
    } else if ((m = s.match(/^\[\s*(["'])([^"']+)\1\s*\]/))) {
      cur.push(m[2]);
      s = s.slice(m[0].length).trimStart();
    } else if ((m = s.match(/^:\s*(?:WaitForChild|FindFirstChild)\s*\(\s*(["'])([^"']+)\1(?:\s*,[^)]*)?\s*\)/))) {
      cur.push(m[2]);
      s = s.slice(m[0].length).trimStart();
    } else {
      return undefined;
    }
  }
  return cur;
}

/** Resolve a Luau instance path expression (with optional local variable alias map). */
export function resolveInstanceExpr(
  fromSegs: string[],
  expr: string,
  aliases: Map<string, string[]> = new Map(),
): string[] | undefined {
  const s = expr.trim();
  if (!s) return undefined;

  // Modern Luau string requires: require("./Sibling"), require("../Shared/Util"), require("@self/Child")
  const strMatch = s.match(/^(["'])(\.\.?\/[^"']+|@self\/[^"']+)\1$/);
  if (strMatch) {
    const raw = strMatch[2];
    const parts = raw.split("/").filter(Boolean);
    const cur = raw.startsWith("@self/") ? [...fromSegs] : fromSegs.slice(0, -1);
    for (const p of parts) {
      if (p === "." || p === "@self") continue;
      if (p === "..") {
        if (!cur.length) return undefined;
        cur.pop();
      } else {
        cur.push(p);
      }
    }
    return cur.length ? cur : undefined;
  }

  // game:GetService("Service")...
  const svcMatch = s.match(/^game\s*:\s*GetService\s*\(\s*(["'])([A-Za-z0-9_]+)\1\s*\)(.*)$/s);
  if (svcMatch) {
    return parseChain([svcMatch[2]], svcMatch[3]);
  }

  // script...
  if (s === "script" || /^script\s*[.:\[]/.test(s)) {
    return parseChain(fromSegs, s.slice("script".length));
  }

  // workspace...
  if (s === "workspace" || /^workspace\s*[.:\[]/.test(s)) {
    return parseChain(["Workspace"], s.slice("workspace".length));
  }

  // game.Service... or game:WaitForChild("Service")...
  if (/^game\s*[.:\[]/.test(s)) {
    const res = parseChain([], s.slice("game".length));
    return res && res.length ? res : undefined;
  }

  // Leading identifier: either a known local alias or a top-level service name
  const idMatch = s.match(/^([A-Za-z_][A-Za-z0-9_]*)(.*)$/s);
  if (idMatch) {
    const [, ident, rest] = idMatch;
    const base = aliases.get(ident) ?? (ROOT_SERVICES.has(ident) ? [ident] : undefined);
    if (base) {
      return parseChain(base, rest);
    }
  }

  return undefined;
}

/** Extract simple `local Var = <instance expr>` aliases in declaration order. */
function collectAliases(fromSegs: string[], code: string): Map<string, string[]> {
  const aliases = new Map<string, string[]>();
  const re = /\blocal\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*[^=\n]+)?=\s*([^\n;]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    const [, name, rhs] = m;
    const resolved = resolveInstanceExpr(fromSegs, rhs.trim(), aliases);
    if (resolved && resolved.length) {
      aliases.set(name, resolved);
    }
  }
  return aliases;
}

function isClientScript(sc: ScriptSource): boolean {
  return sc.cls === "LocalScript" || (sc.cls === "Script" && sc.rc === "Client");
}

export interface AnalyzeOptions {
  /** Known non-script instance paths (segment keys joined by `\0`) to avoid false broken-require hits. */
  knownNodes?: Set<string>;
  /** When set, only emit diagnostics originating from scripts whose normalized key is in this set. */
  scopeKeys?: Set<string>;
}

/** Analyze static require() graph, cycles, boundary leaks, and GetService typos across scripts. */
export function analyzeScripts(scripts: ScriptSource[], knownNodesOrOpts?: Set<string> | AnalyzeOptions): StaticDiagnostic[] {
  const opts: AnalyzeOptions = knownNodesOrOpts instanceof Set ? { knownNodes: knownNodesOrOpts } : (knownNodesOrOpts ?? {});
  const diagnostics: StaticDiagnostic[] = [];
  const byKey = new Map<string, ScriptSource>();
  const stripSuffix = (s: string) => s.replace(/~\d+$/, "");
  const normKey = (segs: string[]) => segs.map(stripSuffix).join("\u0000");

  for (const sc of scripts) {
    byKey.set(normKey(sc.segs), sc);
  }

  const inScope = (k: string) => !opts.scopeKeys || opts.scopeKeys.has(k);
  const edges = new Map<string, { target: string; line: number }[]>();

  for (const sc of scripts) {
    const fromName = sc.segs.join(".");
    const fromKey = normKey(sc.segs);
    const code = stripComments(sc.source);
    const aliases = collectAliases(sc.segs, code);
    const deps: { target: string; line: number }[] = [];

    // Check GetService("...")
    if (inScope(fromKey)) {
      const svcRe = /GetService\s*\(\s*(["'])([^"']+)\1\s*\)/g;
      let sm: RegExpExecArray | null;
      while ((sm = svcRe.exec(code)) !== null) {
        if (!KNOWN_SERVICES.has(sm[2])) {
          diagnostics.push({
            script: fromName,
            line: lineOf(code, sm.index),
            kind: "bad-service",
            message: `Unknown Roblox service '${sm[2]}' in GetService()`,
          });
        }
      }
    }

    // Check require(...) with full balanced-paren parsing
    for (const call of extractCalls(code, "require")) {
      // Skip numeric asset IDs: require(123456)
      if (/^\d+$/.test(call.arg)) continue;
      const targetSegs = resolveInstanceExpr(sc.segs, call.arg, aliases);
      if (!targetSegs || !targetSegs.length) continue;
      const line = lineOf(code, call.index);
      const targetKey = normKey(targetSegs);
      const target = byKey.get(targetKey);

      if (target) {
        deps.push({ target: targetKey, line });
        if (inScope(fromKey)) {
          if (target.cls !== "ModuleScript") {
            diagnostics.push({
              script: fromName,
              line,
              kind: "non-module-require",
              message: `require(${call.arg}) targets ${target.cls} '${targetSegs.join(".")}' (only ModuleScripts can be required)`,
            });
          }
          if (isClientScript(sc) && SERVER_ONLY_SERVICES.has(targetSegs[0])) {
            diagnostics.push({
              script: fromName,
              line,
              kind: "boundary-leak",
              message: `Client script cannot require server-only module '${targetSegs.join(".")}'`,
            });
          }
        }
      } else if (inScope(fromKey) && (!opts.knownNodes || !opts.knownNodes.has(targetKey))) {
        if (isClientScript(sc) && SERVER_ONLY_SERVICES.has(targetSegs[0])) {
          diagnostics.push({
            script: fromName,
            line,
            kind: "boundary-leak",
            message: `Client script cannot require server-only path '${targetSegs.join(".")}'`,
          });
        } else {
          diagnostics.push({
            script: fromName,
            line,
            kind: "broken-require",
            message: `require(${call.arg}) -> '${targetSegs.join(".")}' not found among scripts`,
          });
        }
      }
    }
    edges.set(fromKey, deps);
  }

  // Cycle detection (DFS)
  const state = new Map<string, 1 | 2>(); // 1=visiting, 2=done
  const stack: string[] = [];
  const reportedCycles = new Set<string>();

  const dfs = (u: string) => {
    state.set(u, 1);
    stack.push(u);
    for (const { target: v, line } of edges.get(u) ?? []) {
      const st = state.get(v);
      if (st === 1) {
        const idx = stack.indexOf(v);
        const cycleKeys = [...stack.slice(idx), v];
        if (!cycleKeys.some(inScope)) continue;
        const cycle = cycleKeys.map((k) => byKey.get(k)?.segs.join(".") ?? k);
        const sig = [...cycleKeys.slice(0, -1)].sort().join("|");
        if (!reportedCycles.has(sig)) {
          reportedCycles.add(sig);
          diagnostics.push({
            script: byKey.get(u)?.segs.join(".") ?? u,
            line,
            kind: "cycle",
            message: `Circular require(): ${cycle.join(" -> ")}`,
          });
        }
      } else if (!st) {
        dfs(v);
      }
    }
    stack.pop();
    state.set(u, 2);
  };

  for (const k of edges.keys()) {
    if (!state.get(k)) dfs(k);
  }

  return diagnostics;
}

export async function runExternalAnalyzers(dir: string, sourcemapFile?: string): Promise<string[]> {
  const out: string[] = [];
  const absDir = path.resolve(dir);
  if (!fs.existsSync(absDir)) return out;

  // luau-analyze
  try {
    const args = ["--formatter=plain"];
    if (sourcemapFile && fs.existsSync(sourcemapFile)) args.push(`--sourcemap=${sourcemapFile}`);
    args.push(absDir);
    await execFileAsync("luau-analyze", args, { timeout: 20_000 });
    out.push("✔ luau-analyze: 0 issues");
  } catch (e: any) {
    if (e?.code !== "ENOENT") {
      const msg = String(e.stdout || e.stderr || e.message || "").trim();
      if (msg) out.push(`luau-analyze:\n${msg.split(/\r?\n/).slice(0, 40).join("\n")}`);
    }
  }

  // selene
  try {
    await execFileAsync("selene", ["--display-style=quiet", absDir], { timeout: 20_000 });
    out.push("✔ selene: 0 issues");
  } catch (e: any) {
    if (e?.code !== "ENOENT") {
      const msg = String(e.stdout || e.stderr || e.message || "").trim();
      if (msg) out.push(`selene:\n${msg.split(/\r?\n/).slice(0, 40).join("\n")}`);
    }
  }

  return out;
}

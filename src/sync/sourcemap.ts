// Rojo-compatible sourcemap.json and .luaurc generation for Luau LSP & luau-analyze.
// Always preserves full ancestor chains to every script (at any depth) while keeping Workspace geometry compact.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Studio } from "../studio.js";
import { mapScripts, StudioScript } from "./mapping.js";

export interface SourcemapNode {
  name: string;
  className: string;
  filePaths?: string[];
  children?: SourcemapNode[];
}

export interface TreeInstanceNode {
  name: string;
  seg: string;
  className: string;
  children?: TreeInstanceNode[];
}

const TREE_LUA = `
local maxDepth = DATA.maxDepth or 6
local includeGeometry = DATA.includeGeometry == true
local scriptRoots = {
 ServerScriptService = true, ServerStorage = true, ReplicatedStorage = true, ReplicatedFirst = true,
 StarterGui = true, StarterPack = true, StarterPlayer = true, Teams = true, SoundService = true,
 Lighting = true, Chat = true, TextChatService = true,
}
-- Mark every ancestor of every script so deeply nested scripts (e.g. depth 10 UI/Workspace) are NEVER truncated.
local hasScript = {}
for i, s in __scripts() do
 local x = s
 while x and x ~= game do
  hasScript[x] = true
  x = x.Parent
 end
 if i % 200 == 0 then task.wait() end
end
local seen = 0
local function rec(inst, depth, inWorkspace)
 local out = {}
 local ok, ch = pcall(inst.GetChildren, inst)
 if not ok then return out end
 local nonScriptGeo = 0
 for _, c in ch do
  seen += 1
  if seen % 1500 == 0 then task.wait() end
  local okn, nm = pcall(function() return c.Name end)
  if okn and not (inst == game and __SKIP[nm]) then
   local cls = c.ClassName
   local isWs = inWorkspace or (inst == game and nm == "Workspace")
   local keep = hasScript[c] or includeGeometry or not isWs or depth <= 2 or (not c:IsA("BasePart") and not c:IsA("JointInstance") and not c:IsA("Constraint") and not c:IsA("FaceInstance"))
   if keep and isWs and not hasScript[c] and not includeGeometry then
    nonScriptGeo += 1
    if nonScriptGeo > 120 then keep = false end
   end
   if keep then
    local node = { name = nm, seg = __seg(c), className = cls }
    local nextInWs = isWs
    local descend = hasScript[c] or depth < maxDepth or (not isWs and scriptRoots[nm])
    if descend and depth < 32 then
     local kids = rec(c, depth + 1, nextInWs)
     if #kids > 0 then node.children = kids end
    end
    table.insert(out, node)
   end
  end
 end
 return out
end
return __HS:JSONEncode(rec(game, 1, false))
`;

/** Build a Rojo-compatible sourcemap tree from Studio tree + mapped script paths. */
export function buildSourcemap(
  placeName: string,
  roots: TreeInstanceNode[],
  scriptFileBySegPath: Map<string, string>,
  filePrefix: string,
): SourcemapNode {
  const prefix = filePrefix ? filePrefix.replace(/\\/g, "/").replace(/\/+$/, "") + "/" : "";
  const convert = (node: TreeInstanceNode, segs: string[]): SourcemapNode => {
    const nextSegs = [...segs, node.seg];
    const rel = scriptFileBySegPath.get(nextSegs.join("\u0000"));
    const out: SourcemapNode = { name: node.name, className: node.className };
    if (rel) out.filePaths = [prefix + rel];
    if (node.children?.length) {
      out.children = node.children.map((c) => convert(c, nextSegs));
    }
    return out;
  };
  return {
    name: placeName,
    className: "DataModel",
    children: roots.map((r) => convert(r, [])),
  };
}

export async function generateSourcemap(
  studio: Studio,
  opts: { dir: string; outFile?: string; studio?: string; maxDepth?: number; writeLuaurc?: boolean; scripts?: StudioScript[]; includeGeometry?: boolean },
): Promise<{ outFile: string; nodes: number; scriptsMapped: number; luaurcCreated: boolean }> {
  const s = await studio.resolve(opts.studio);
  const outFile = path.resolve(opts.outFile ?? "sourcemap.json");
  const outDir = path.dirname(outFile);
  const relDir = path.relative(outDir, path.resolve(opts.dir)).split(path.sep).join("/");
  const filePrefix = relDir === "." ? "" : relDir;

  const [rawTree, rawScripts] = await Promise.all([
    studio.rpc<string>(
      TREE_LUA,
      { maxDepth: opts.maxDepth ?? 6, includeGeometry: !!opts.includeGeometry },
      { studio: opts.studio, context: "edit", timeoutMs: 120_000 },
    ),
    opts.scripts
      ? Promise.resolve(opts.scripts)
      : studio.rpc<string>(
          `local out = {} for i, s in __scripts() do local ok, rc = pcall(function() return s.RunContext.Name end) table.insert(out, { s = __segs(s), c = s.ClassName, rc = ok and rc or nil, h = "" }) if i % 80 == 0 then task.wait() end end return __HS:JSONEncode(out)`,
          undefined,
          { studio: opts.studio, context: "edit", timeoutMs: 120_000 },
        ).then((j) => (JSON.parse(j) as any[]).map((x) => ({ segs: x.s, cls: x.c, rc: x.rc ?? undefined, hash: x.h ?? "" }) as StudioScript)),
  ]);

  const roots = JSON.parse(rawTree) as TreeInstanceNode[];
  const mapped = mapScripts(rawScripts);
  const bySeg = new Map<string, string>();
  for (const [rel, sc] of mapped) bySeg.set(sc.segs.join("\u0000"), rel);

  const tree = buildSourcemap(s.name, roots, bySeg, filePrefix);
  await fsp.mkdir(outDir, { recursive: true });
  await fsp.writeFile(outFile, JSON.stringify(tree, null, 2) + "\n");

  let luaurcCreated = false;
  if (opts.writeLuaurc) {
    const rcPath = path.join(outDir, ".luaurc");
    if (!fs.existsSync(rcPath)) {
      await fsp.writeFile(rcPath, JSON.stringify({ languageMode: "nonstrict", lint: { "*": true }, globals: [] }, null, 2) + "\n");
      luaurcCreated = true;
    }
  }

  let nodes = 0;
  const count = (n: SourcemapNode) => {
    nodes++;
    n.children?.forEach(count);
  };
  count(tree);

  return { outFile, nodes, scriptsMapped: bySeg.size, luaurcCreated };
}

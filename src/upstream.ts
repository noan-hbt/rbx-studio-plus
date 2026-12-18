// Connection to Roblox Studio's built-in MCP server (we are its MCP client).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type ToolContent = { type: string; text?: string; data?: string; mimeType?: string; [k: string]: unknown };
export interface ToolResult { content: ToolContent[]; isError?: boolean }
export interface UpstreamTool { name: string; description?: string; inputSchema: any }

export class UpstreamError extends Error {}

export function upstreamBridgePath(): string | undefined {
  if (process.env.RBX_UPSTREAM_CMD) return undefined;
  if (process.platform === "win32") {
    return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "Roblox", "mcp.bat");
  }
  return "/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP";
}

export function upstreamCommand(): { command: string; args: string[] } {
  const env = process.env.RBX_UPSTREAM_CMD;
  if (env) {
    let arr: unknown;
    try { arr = JSON.parse(env); } catch { throw new UpstreamError(`Invalid RBX_UPSTREAM_CMD JSON: ${env}`); }
    if (!Array.isArray(arr) || !arr.length || !arr.every((x) => typeof x === "string")) {
      throw new UpstreamError("RBX_UPSTREAM_CMD must be a non-empty JSON string array.");
    }
    return { command: arr[0], args: arr.slice(1) };
  }
  const bridge = upstreamBridgePath()!;
  if (process.platform === "win32") {
    return { command: "cmd.exe", args: ["/c", bridge] };
  }
  return { command: bridge, args: [] };
}

export const DEFAULT_TIMEOUT_MS = Number(process.env.RBX_TIMEOUT_MS ?? 60_000);

const NOT_RUNNING_HINT =
  "Is Roblox Studio open with a place loaded and 'Enable Studio as MCP server' turned on (Assistant → … → Manage MCP Servers)?";

const MAX_STDERR_LINES = 20;

export class Upstream {
  private client?: Client;
  private connecting?: Promise<Client>;
  private tools?: UpstreamTool[];
  private stderrTail: string[] = [];
  private resetListeners = new Set<() => void>();

  /** Subscribe to bridge disconnect/reset events so caches can be invalidated. */
  onReset(fn: () => void): () => void {
    this.resetListeners.add(fn);
    return () => { this.resetListeners.delete(fn); };
  }

  private emitReset() {
    for (const fn of this.resetListeners) {
      try { fn(); } catch { /* ignore listener errors */ }
    }
  }

  private recordStderr(chunk: Buffer | string) {
    const lines = String(chunk).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return;
    this.stderrTail.push(...lines);
    if (this.stderrTail.length > MAX_STDERR_LINES) {
      this.stderrTail.splice(0, this.stderrTail.length - MAX_STDERR_LINES);
    }
  }

  private stderrHint(): string {
    if (!this.stderrTail.length) return "";
    return `\nBridge stderr (recent):\n  ${this.stderrTail.slice(-5).join("\n  ")}`;
  }

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const bridge = upstreamBridgePath();
      if (bridge && !fs.existsSync(bridge)) {
        throw new UpstreamError(`Roblox Studio MCP bridge not found at '${bridge}'. Install/update Roblox Studio or set RBX_UPSTREAM_CMD.`);
      }
      const { command, args } = upstreamCommand();
      const transport = new StdioClientTransport({ command, args, stderr: "pipe" });
      this.stderrTail = [];
      // Always drain piped stderr so the OS pipe buffer (64 KB on Windows) can never deadlock the bridge.
      const stderrStream = transport.stderr;
      if (stderrStream) {
        stderrStream.on("data", (chunk: Buffer | string) => this.recordStderr(chunk));
        stderrStream.on("error", () => {});
      }
      const client = new Client({ name: "rbx-studio-plus", version: "0.3.0" });
      transport.onclose = () => {
        if (this.client === client) {
          this.client = undefined;
          this.tools = undefined;
          this.emitReset();
        }
      };
      try {
        await withTimeout(
          client.connect(transport),
          30_000,
          `Could not start Studio's MCP bridge (${command} ${args.join(" ")}). ${NOT_RUNNING_HINT}${this.stderrHint()}`,
        );
      } catch (e) {
        await transport.close().catch(() => {});
        throw e;
      }
      this.client = client;
      return client;
    })();
    try { return await this.connecting; } finally { this.connecting = undefined; }
  }

  async listTools(): Promise<UpstreamTool[]> {
    if (this.tools) return this.tools;
    const c = await this.connect();
    const r = await c.listTools();
    this.tools = r.tools as UpstreamTool[];
    return this.tools;
  }

  /** Calls an upstream tool. Reconnects once if the bridge died. */
  async call(name: string, args: Record<string, unknown>, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<ToolResult> {
    for (let attempt = 0; ; attempt++) {
      let c: Client | undefined;
      try {
        c = await this.connect();
        const r = await c.callTool(
          { name, arguments: args },
          undefined,
          { timeout: timeoutMs, resetTimeoutOnProgress: true, maxTotalTimeout: timeoutMs },
        );
        return r as unknown as ToolResult;
      } catch (e: any) {
        if (e instanceof UpstreamError) throw e;
        const msg = String(e?.message ?? e);
        const isTimeout = /timed? ?out|-32001/i.test(msg);
        if (isTimeout) {
          throw new UpstreamError(
            `Studio did not answer '${name}' within ${Math.round(timeoutMs / 1000)}s. If the code was heavy, split it and call task.wait() between chunks. ${NOT_RUNNING_HINT}`,
          );
        }
        if (attempt === 0 && /closed|EPIPE|not connected|ECONNRESET|ERR_IPC|-32000/i.test(msg)) {
          // Guard against clearing a freshly reconnected client created by a concurrent call.
          if (c && this.client === c) {
            await c.close().catch(() => {});
            this.client = undefined;
            this.tools = undefined;
            this.emitReset();
          }
          continue;
        }
        throw new UpstreamError(`${msg}. ${NOT_RUNNING_HINT}${this.stderrHint()}`);
      }
    }
  }

  async close() {
    const c = this.client;
    this.client = undefined;
    this.tools = undefined;
    await c?.close().catch(() => {});
    this.emitReset();
  }
}

export function textOf(r: ToolResult): string {
  return r.content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
}

export function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new UpstreamError(msg)), ms);
    t.unref?.();
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/**
 * claude-directory.SESSION.1 — the MCP sessions of the Claude Directory address. Its own Durable Object class, so a
 * session opened on /mcp can never be continued here (or the other way round) with the other address's tools.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { DIRECTORY_TOOLS, directoryCall, directoryTool } from "./claude-directory";
import { RelayMCP } from "./relay-mcp";
import type { ToolDefinition } from "./tools";

export class ClaudeDirectoryMCP extends RelayMCP {
  server = new McpServer({ name: "Kaption for WhatsApp", version: "1.0.0" }) as any;

  protected override readonly fullSurface: boolean = false;

  protected override surfaceTools(): readonly ToolDefinition[] {
    return DIRECTORY_TOOLS;
  }

  protected override surfaceTool(tool: ToolDefinition): ToolDefinition {
    return directoryTool(tool);
  }

  protected override surfaceCall(name: string, args: Record<string, unknown>) {
    return directoryCall(name, args);
  }
}

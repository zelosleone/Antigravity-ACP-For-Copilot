import type * as acp from '@agentclientprotocol/sdk';
import { createHash } from 'node:crypto';
import type * as vscode from 'vscode';
import { SERVER_NAME, type Tool } from './bridge.js';

type CopilotTool = vscode.LanguageModelChatTool;

/** Antigravity shows Copilot's tools to the model as mcp_vscode_<name>. */
export const PREFIX = `mcp_${SERVER_NAME}_`;
// It leaves out, without a word, any tool whose name comes out longer than 64 characters or holds others than these.
const NAME = /^[\w-]+$/;
const NAME_CHARS = 64 - PREFIX.length;
// It has room for about 60,000 characters of definitions, its skills included, and past that it drops the
// largest ones first, again without a word: Copilot's terminal and edit tools. So only what fits is marked
// as loaded. The model reads the definitions of the rest in the prompt and calls them through call_mcp_tool.
const ROOM = 54_000;
const LOADED = { 'antigravity/alwaysLoad': true };
const INDIRECT = 'call_mcp_tool';
// With very many tools Copilot sends groups instead; calling a group's activate_ tool adds its tools in the
// middle of the turn, when Antigravity can't read them anymore. It only gives the model call_mcp_tool while
// some tool isn't loaded, so these never are.
const GROUP = 'activate_';
const MORE_TOOLS =
  `These tools of Copilot's are available too. Call them through ${INDIRECT}, with ServerName "${SERVER_NAME}" and the tool's name as ToolName. ` +
  'This is their full definition, so there is no schema file to read first.';
// Antigravity has the model fill in this field of its own with every call to a loaded tool.
const EXTRA = 'toolSummary';

/** What one session's server has read of Copilot's tools, and what its model was told about the others. */
export class Catalog {
  private read = '';
  private loaded: ReadonlySet<string> = new Set();
  private indirect = false;
  private readonly told = new Set<string>();

  /** The list for the server; `skills` are the sizes of the skills that share the room for definitions. */
  list(tools: readonly CopilotTool[], skills: readonly number[]): Tool[] {
    const offered = offer(tools, skills);
    this.read = JSON.stringify(offered);
    this.loaded = new Set(offered.filter((tool) => tool._meta).map((tool) => tool.name));
    this.indirect = this.loaded.size < offered.length;
    return offered;
  }

  /** Whether the server has yet to read this list. */
  outdated(tools: readonly CopilotTool[], skills: readonly number[]): boolean {
    return JSON.stringify(offer(tools, skills)) !== this.read;
  }

  /** The definitions the model hasn't had yet of the tools that aren't loaded, for the prompt. */
  news(tools: readonly CopilotTool[]): string {
    const rest = tools.map(toMcpTool).filter((tool) => !this.loaded.has(tool.name));
    const fresh = rest.map(definition).filter((text) => !this.told.has(text));
    if (!this.indirect || fresh.length === 0) return '';
    for (const text of fresh) this.told.add(text);
    return ['<more_tools>', MORE_TOOLS, ...fresh, '</more_tools>'].join('\n');
  }
}

/** The call to one of Copilot's tools behind a tool call of Antigravity's; `tool` is missing when Copilot has none by that name. */
export function copilotCall(call: acp.ToolCallUpdate, tools: readonly CopilotTool[]): { name: string; input: Record<string, unknown>; tool?: CopilotTool } | undefined {
  const raw = isRecord(call.rawInput) ? call.rawInput : {};
  if (call.name?.startsWith(PREFIX)) {
    const name = call.name.slice(PREFIX.length);
    return { name, input: Object.fromEntries(Object.entries(raw).filter(([key]) => key !== EXTRA)), tool: findTool(name, tools) };
  }
  if (call.name !== INDIRECT || raw.ServerName !== SERVER_NAME) return undefined;
  const name = String(raw.ToolName);
  return { name, input: isRecord(raw.Arguments) ? raw.Arguments : {}, tool: findTool(name, tools) };
}

/** Copilot's tool by the name Antigravity has for it. */
export function findTool(name: string, tools: readonly CopilotTool[]): CopilotTool | undefined {
  return tools.find((tool) => mcpName(tool.name) === name);
}

/** The same arguments with keys in any order. */
export function keyOf(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(keyOf).join(',')}]`;
  if (!isRecord(value)) return JSON.stringify(value) ?? 'null';
  const entries = Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${keyOf(value[key])}`);
  return `{${entries.join(',')}}`;
}

// Copilot's own tools come first, those of the user's MCP servers after them.
function offer(tools: readonly CopilotTool[], skills: readonly number[]): Tool[] {
  const loaded = new Set<string>();
  let used = 0;
  let largest = 0;
  for (const tool of [...tools].sort((a, b) => Number(fromMcp(a)) - Number(fromMcp(b)))) {
    const size = sizeOf(toMcpTool(tool));
    // Skills larger than every loaded tool are dropped before any of the tools.
    const ahead = skills.filter((skill) => skill <= Math.max(largest, size)).reduce((sum, skill) => sum + skill, 0);
    if (tool.name.startsWith(GROUP) || ahead + used + size > ROOM) continue;
    used += size;
    largest = Math.max(largest, size);
    loaded.add(tool.name);
  }
  return tools.map((tool) => ({ ...toMcpTool(tool), ...(loaded.has(tool.name) ? { _meta: LOADED } : {}) }));
}

function definition({ name, description, inputSchema }: Tool): string {
  return JSON.stringify({ name, description, parameters: inputSchema });
}

// The names and schemas pass through unchanged where they can.
function toMcpTool(tool: CopilotTool): Tool {
  const schema = (tool.inputSchema ?? {}) as Record<string, unknown>;
  const name = mcpName(tool.name);
  return { name, description: name === tool.name ? tool.description : `Copilot's ${tool.name}. ${tool.description}`, inputSchema: { ...schema, type: 'object' } };
}

function mcpName(name: string): string {
  if (NAME.test(name) && name.length <= NAME_CHARS) return name;
  const suffix = `_${createHash('sha256').update(name).digest('hex').slice(0, 8)}`;
  return name.replace(/[^\w-]/g, '_').slice(0, NAME_CHARS - suffix.length) + suffix;
}

function sizeOf(tool: Tool): number {
  return PREFIX.length + JSON.stringify(tool).length;
}

// VS Code names the tools of the user's MCP servers this way.
function fromMcp(tool: CopilotTool): boolean {
  return tool.name.startsWith('mcp_');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

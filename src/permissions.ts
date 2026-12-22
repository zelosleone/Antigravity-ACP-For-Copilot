import type * as acp from '@agentclientprotocol/sdk';
import { normalize, relative } from 'node:path';
import * as vscode from 'vscode';

/** How Antigravity's own tools are handled; Copilot's tools always go through Copilot. */
export type PermissionMode = 'copilot' | 'default' | 'auto_edit' | 'yolo';

export const PERMISSION_MODES: readonly { id: PermissionMode; label: string; description: string; note: string }[] = [
  {
    id: 'copilot',
    label: 'Copilot Tools',
    description: "Edits and commands go through Copilot's tools; Antigravity's own are turned off",
    note: 'Use them for edits and terminal commands: your built-in edit and command tools are turned off here.',
  },
  {
    id: 'default',
    label: 'Ask',
    description: 'Antigravity asks before each of its own edits and commands',
    note: 'Your built-in tools work too; the user approves each of their edits and commands.',
  },
  {
    id: 'auto_edit',
    label: 'Auto Edit',
    description: "Antigravity's own file edits run without asking; its commands ask",
    note: 'Your built-in tools work too; their file edits run without asking, and the user approves their commands.',
  },
  {
    id: 'yolo',
    label: 'YOLO',
    description: "Antigravity's own edits and commands run without asking",
    note: 'Your built-in tools work too and run without asking.',
  },
];

const FILE_KINDS: readonly string[] = ['edit', 'delete', 'move'];
const VERBS: Record<string, { done: string; asked: string }> = {
  read: { done: 'Read', asked: 'read' },
  edit: { done: 'Edited', asked: 'edit' },
  delete: { done: 'Deleted', asked: 'delete' },
  move: { done: 'Moved', asked: 'move' },
};
// A checklist for Antigravity's own interface.
const SILENT = 'update_steps';
// Ends the turn, and takes the user's next message for the answer.
const QUESTION = 'ask_question';
const DETAIL_CHARS = 1200;

/** The folder the user works in, and the server's own home. */
export interface Places {
  workspace: string;
  home: string;
}

/** The answer to Antigravity's request to run one of its own tools. */
export function decide(request: acp.RequestPermissionRequest, mode: PermissionMode, { workspace, home }: Places): acp.RequestPermissionResponse | Promise<acp.RequestPermissionResponse> {
  return allowed(request.toolCall, mode, home) ? choose(request, 'allow_once') : ask(request, workspace);
}

export function choose(request: acp.RequestPermissionRequest, kind: acp.PermissionOptionKind): acp.RequestPermissionResponse {
  const option = request.options.find((candidate) => candidate.kind === kind);
  return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : { outcome: { outcome: 'cancelled' } };
}

/** Whether an answer lets the tool run. */
export function permits(request: acp.RequestPermissionRequest, { outcome }: acp.RequestPermissionResponse): boolean {
  return outcome.outcome === 'selected' && request.options.some((option) => option.optionId === outcome.optionId && option.kind.startsWith('allow'));
}

/** What the chat shows of a tool Antigravity runs itself: a line, or the question it asks. Undefined for what is internal. */
export function describe(call: acp.ToolCallUpdate, { workspace, home }: Places): string | undefined {
  // Its plans, task lists and notes live in its own home.
  if (call.name === SILENT || paths(call).some((path) => inside(home, path))) return undefined;
  return call.name === QUESTION ? questions(call.rawInput) : `> ${account(call, workspace)}`;
}

/** What the chat shows of a tool the user refused; Antigravity ends the turn there without a word. */
export function refusal(call: acp.ToolCallUpdate, { workspace }: Places): string {
  return `> Not allowed to ${wish(call, workspace)}`;
}

function account(call: acp.ToolCallUpdate, workspace: string): string {
  if (call.kind === 'execute') return `Ran \`${titleOf(call)}\``;
  if (call.kind === 'search') return `Searched ${titleOf(call)}`;
  const where = files(call, workspace).map((file) => `\`${file}\``);
  const verb = VERBS[call.kind ?? ''];
  return verb && where.length > 0 ? `${verb.done} ${where.join(', ')}` : `Used \`${call.name ?? titleOf(call)}\``;
}

function paths(call: acp.ToolCallUpdate): string[] {
  const fromContent = (call.content ?? []).flatMap((item) => (item.type === 'diff' ? [item.path] : []));
  return [...new Set([...(call.locations ?? []).map((location) => location.path), ...fromContent].map(fromUri))];
}

// On Windows the server has some paths the way they stand in a file:// address, as "/c:/Users/...".
function fromUri(path: string): string {
  return /^\/[a-zA-Z]:\//.test(path) ? normalize(path.slice(1)) : path;
}

function inside(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel !== '' && !rel.startsWith('..') && !/^[a-zA-Z]:/.test(rel);
}

// Its plans, task lists and notes live in its own home, never among the user's files. It asks before it
// reads outside the first folder of the window; the others are the user's workspace too.
function allowed(call: acp.ToolCallUpdate, mode: PermissionMode, home: string): boolean {
  if (mode === 'yolo' || (mode === 'auto_edit' && FILE_KINDS.includes(call.kind ?? ''))) return true;
  const open = call.kind === 'read' ? (vscode.workspace.workspaceFolders ?? []).map(({ uri }) => uri.fsPath) : [];
  const where = paths(call);
  return where.length > 0 && where.every((path) => [home, ...open].some((folder) => inside(folder, path)));
}

// The server's own options (Allow, Deny), in a modal like VS Code's other approvals.
async function ask(request: acp.RequestPermissionRequest, workspace: string): Promise<acp.RequestPermissionResponse> {
  const { toolCall, options } = request;
  const message = `Antigravity wants to ${wish(toolCall, workspace)}`;
  // Without an answer (the dialog was closed, or VS Code couldn't show it) it's a no.
  const choice = await vscode.window.showWarningMessage(message, { modal: true, detail: detail(toolCall) }, ...options.map((option) => option.name)).then(undefined, () => undefined);
  const option = options.find((candidate) => candidate.name === choice);
  return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : choose(request, 'reject_once');
}

function wish(call: acp.ToolCallUpdate, workspace: string): string {
  const where = files(call, workspace);
  const verb = VERBS[call.kind ?? ''];
  if (verb && where.length > 0) return `${verb.asked} ${where.join(', ')}`;
  return `run: ${call.kind === 'other' ? call.name : titleOf(call)}`;
}

function detail(call: acp.ToolCallUpdate): string {
  const diffs = (call.content ?? []).flatMap((item) => (item.type === 'diff' ? [`${item.path}\n${item.newText}`] : []));
  const parts = [call.kind ? `Kind: ${call.kind}` : '', ...diffs, diffs.length > 0 ? '' : JSON.stringify(call.rawInput ?? {}, null, 2)];
  const text = parts.filter(Boolean).join('\n\n');
  return text.length > DETAIL_CHARS ? `${text.slice(0, DETAIL_CHARS)}…` : text;
}

function questions(input: unknown): string {
  const asked = (input as { questions?: { question?: string; options?: string[] }[] } | undefined)?.questions ?? [];
  return asked.map(({ question, options = [] }) => [`**${question}**`, '', ...options.map((option) => `- ${option}`)].join('\n')).join('\n\n');
}

function files(call: acp.ToolCallUpdate, workspace: string): string[] {
  return paths(call).map((path) => (inside(workspace, path) ? relative(workspace, path) : path));
}

function titleOf(call: acp.ToolCallUpdate): string {
  const line = (call.title ?? call.name ?? 'a tool').replace(/\s+/g, ' ').trim();
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

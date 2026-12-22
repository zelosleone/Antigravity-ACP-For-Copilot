import type { ContentBlock } from '@agentclientprotocol/sdk';
import * as vscode from 'vscode';
import type { CallToolResult } from './bridge.js';
import { PERMISSION_MODES, type PermissionMode } from './permissions.js';
import { PREFIX } from './tools.js';

export type Block = Extract<ContentBlock, { type: 'text' | 'image' }>;
type Message = vscode.LanguageModelChatRequestMessage;

// Copilot sends its system prompt with the proposed System role, which the stable typings lack.
const SYSTEM_ROLE = 3 as vscode.LanguageModelChatMessageRole;
const IMAGE_TYPES: readonly string[] = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
const IMAGE_CHARS = 6000;
// Copilot compacts a chat by sending its prompt once more with a request for a summary at the end, worded
// one way in VS Code's "Local" chats and another in its "Copilot" ones.
const COMPACTION = /compacted[^]*<summary>|summary of the conversation so far[^]*compacted/;
const REPLAY_NOTE =
  'This conversation started in an earlier session that has ended. Its transcript follows, with tool calls ' +
  'and results shown as text for reference only. Continue from where it stops and call tools normally.';
const MISSED_NOTE = 'The conversation went on without you since your last reply. The tool calls below have already run, with these results.';

export interface ChatRequest {
  system: string;
  assistantCount: number;
  /** Tool call ids and text of the last assistant message: what a live session must have produced last. */
  lastCalls: string[];
  lastText: string;
  /** Results for those tool calls, when the request continues a tool round. */
  results?: Map<string, Block[]>;
  /** New user content after the last assistant message (after the results, if any). */
  prompt: Block[];
  /** Everything before the new content, replayed when no live session holds it. */
  history: readonly Message[];
  /** A side request (compaction). The chat's next one may come at the same time, and goes on in the live session. */
  fork: boolean;
}

export function parseRequest(messages: readonly Message[]): ChatRequest {
  const chat = messages.filter((message) => message.role !== SYSTEM_ROLE);
  const last = chat.findLastIndex(isAssistant);
  const { results, extra } = splitTail(chat.slice(last + 1));
  const system = messages.filter((message) => message.role === SYSTEM_ROLE).map(textOf).join('\n\n');
  return { system, ...upTo(chat, last), results, prompt: extra, fork: isCompaction(extra) };
}

/**
 * The request as it is to a session that gave the chat's nth reply. What the chat has gained since then without
 * it becomes text: Copilot makes a call of its own when a background command or subagent has finished, and
 * another model may have answered in between.
 */
export function seenAfter(request: ChatRequest, replies: number): ChatRequest {
  const { history } = request;
  const reply = [...history.keys()].filter((i) => isAssistant(history[i]))[replies - 1];
  if (reply === undefined || reply === history.length - 1) return request;
  const seen = upTo(history, reply);
  const own = (part: unknown) => part instanceof vscode.LanguageModelToolResultPart && seen.lastCalls.includes(part.callId);
  const missed = history.slice(reply + 1);
  const { results } = splitTail(missed.map((message) => ({ ...message, content: message.content.filter(own) })));
  const others = missed.map((message) => ({ ...message, content: message.content.filter((part) => !own(part)) }));
  const text = transcript('missed_messages', MISSED_NOTE, others, request.results);
  return { ...request, ...seen, results, prompt: [{ type: 'text', text }, ...request.prompt] };
}

/** The opening message of a new session: Copilot's instructions, tools the model can't see otherwise, the replayed history, then the new content. */
export function firstPrompt(request: ChatRequest, mode: PermissionMode, moreTools: string): Block[] {
  const history = request.history.length > 0 ? transcript('conversation_history', REPLAY_NOTE, request.history, request.results) : '';
  return [instructions(request.system, mode), moreTools, history].flatMap(textBlocks).concat(nonEmpty(request.prompt));
}

/** The new content for a copy of the chat's session, which may still wait on the results if there are any. */
export function asidePrompt({ history, results, prompt }: ChatRequest): Block[] {
  return [...textBlocks(results ? renderResults(results, callNames(history)) : ''), ...nonEmpty(prompt)];
}

export function textBlocks(text: string): Block[] {
  return text ? [{ type: 'text', text }] : [];
}

/** Tool results for a live session. Text Copilot added after them rides along with the last one. */
export function resultsWithPrompt(results: Map<string, Block[]>, prompt: Block[]): Map<string, Block[]> {
  const lastId = [...results.keys()].at(-1);
  if (lastId && prompt.length > 0) results.set(lastId, [...(results.get(lastId) ?? []), ...prompt]);
  return results;
}

export function nonEmpty(blocks: Block[]): Block[] {
  return blocks.length > 0 ? blocks : [{ type: 'text', text: 'Continue.' }];
}

export function toToolResult(blocks: Block[]): CallToolResult {
  const content = blocks.map((block) =>
    block.type === 'text' ? { type: 'text' as const, text: block.text } : { type: 'image' as const, data: block.data, mimeType: block.mimeType },
  );
  return { content: content.length > 0 ? content : [{ type: 'text', text: '(no output)' }] };
}

/** Rough size of what the model reads, for token estimates. Images count as a fixed amount. */
export function charsOf(message: Message): number {
  return message.content.reduce<number>((chars, part) => chars + partChars(part), 0);
}

/** Tells a running session that the user switched permission modes. */
export function modeNote(mode: PermissionMode): Block {
  const { label, note } = PERMISSION_MODES.find((candidate) => candidate.id === mode) ?? PERMISSION_MODES[0];
  return { type: 'text', text: `<permissions_changed>The user switched to ${label}. ${note}</permissions_changed>` };
}

// Antigravity keeps its own system prompt; Copilot's goes first in the conversation instead.
function instructions(system: string, mode: PermissionMode): string {
  const { note } = PERMISSION_MODES.find((candidate) => candidate.id === mode) ?? PERMISSION_MODES[0];
  return [
    '<copilot_instructions>',
    'You are the model behind GitHub Copilot Chat in VS Code. The instructions below come from Copilot and take ' +
      `precedence over your defaults. Copilot's tools are available to you with the prefix ${PREFIX} (Copilot's read_file is ${PREFIX}read_file). ${note} ` +
      'Of a result longer than 10 KB you get only the start, the end and the name of a file that has all of it. Your own read_file shows more of a file at once, so prefer it for long ones. ' +
      `Write your answer to the user as message text, since that is all they see of it: a tool such as ${PREFIX}task_complete never replaces it, ` +
      'and a plain question or greeting gets a plain reply.',
    system,
    '</copilot_instructions>',
  ].join('\n\n');
}

function partChars(part: unknown): number {
  if (part instanceof vscode.LanguageModelTextPart) return part.value.length;
  if (part instanceof vscode.LanguageModelToolCallPart) return part.name.length + JSON.stringify(part.input).length;
  if (part instanceof vscode.LanguageModelToolResultPart) return part.content.reduce<number>((n, item) => n + partChars(item), 0);
  return isImage(part) ? IMAGE_CHARS : 0;
}

/** How far the chat is with this message as its last, the reply before the new content. */
function upTo(chat: readonly Message[], last: number): Pick<ChatRequest, 'assistantCount' | 'lastCalls' | 'lastText' | 'history'> {
  const history = chat.slice(0, last + 1);
  const reply = history.at(-1);
  return { assistantCount: history.filter(isAssistant).length, lastCalls: reply ? callIds(reply) : [], lastText: reply ? textOf(reply) : '', history };
}

function isAssistant(message: Message): boolean {
  return message.role === vscode.LanguageModelChatMessageRole.Assistant;
}

function textOf(message: Message): string {
  return message.content
    .filter((part) => part instanceof vscode.LanguageModelTextPart)
    .map((part) => part.value)
    .join('');
}

function callIds(message: Message): string[] {
  return message.content.filter((part) => part instanceof vscode.LanguageModelToolCallPart).map((part) => part.callId);
}

// Copilot sends one user message per tool result, sometimes followed by extra user text.
function splitTail(tail: readonly Message[]): { results?: Map<string, Block[]>; extra: Block[] } {
  const results = new Map<string, Block[]>();
  const extra: Block[] = [];
  for (const part of tail.flatMap((message) => message.content)) {
    if (part instanceof vscode.LanguageModelToolResultPart) results.set(part.callId, resultBlocks(part.content));
    else pushBlock(extra, part);
  }
  return { results: results.size > 0 ? results : undefined, extra };
}

function isCompaction(extra: Block[]): boolean {
  return COMPACTION.test(extra.map((block) => (block.type === 'text' ? block.text : '')).join(''));
}

function resultBlocks(content: readonly unknown[]): Block[] {
  const blocks: Block[] = [];
  for (const item of content) pushBlock(blocks, item instanceof vscode.LanguageModelPromptTsxPart ? toText(item.value) : item);
  return blocks;
}

function toText(value: unknown): vscode.LanguageModelTextPart {
  return new vscode.LanguageModelTextPart(typeof value === 'string' ? value : JSON.stringify(value));
}

function pushBlock(blocks: Block[], part: unknown): void {
  const previous = blocks.at(-1);
  if (part instanceof vscode.LanguageModelTextPart && previous?.type === 'text') previous.text += part.value;
  else if (part instanceof vscode.LanguageModelTextPart) blocks.push({ type: 'text', text: part.value });
  else if (isImage(part)) blocks.push({ type: 'image', data: Buffer.from(part.data).toString('base64'), mimeType: part.mimeType });
}

// Data parts arrived in VS Code 1.106; editors built on older ones (Antigravity, Cursor) have none.
type DataPart = { data: Uint8Array; mimeType: string };
const DataPartClass = (vscode as { LanguageModelDataPart?: new (...args: never[]) => DataPart }).LanguageModelDataPart;

function isImage(part: unknown): part is DataPart {
  return DataPartClass !== undefined && part instanceof DataPartClass && IMAGE_TYPES.includes(part.mimeType);
}

function transcript(tag: string, note: string, messages: readonly Message[], results?: Map<string, Block[]>): string {
  const names = callNames(messages);
  const turns = messages.map((message) => renderTurn(message, names));
  if (results) turns.push(`<user>\n${renderResults(results, names)}\n</user>`);
  return `<${tag}>\n${note}\n\n${turns.filter(Boolean).join('\n\n')}\n</${tag}>`;
}

/** The name of the tool behind each call. */
function callNames(history: readonly Message[]): Map<string, string> {
  const calls = history.flatMap((message) => message.content.filter((part) => part instanceof vscode.LanguageModelToolCallPart));
  return new Map(calls.map((call) => [call.callId, call.name]));
}

function renderTurn(message: Message, names: Map<string, string>): string {
  const lines = message.content.map((part) => renderPart(part, names)).filter(Boolean);
  const role = isAssistant(message) ? 'assistant' : 'user';
  return lines.length > 0 ? `<${role}>\n${lines.join('\n')}\n</${role}>` : '';
}

function renderPart(part: unknown, names: Map<string, string>): string {
  if (part instanceof vscode.LanguageModelTextPart) return part.value;
  if (part instanceof vscode.LanguageModelToolCallPart) return `<tool_call name="${part.name}">${JSON.stringify(part.input)}</tool_call>`;
  if (part instanceof vscode.LanguageModelToolResultPart) return renderResult(names.get(part.callId), resultBlocks(part.content));
  return isImage(part) ? '[image]' : '';
}

function renderResults(results: Map<string, Block[]>, names: Map<string, string>): string {
  return [...results].map(([id, blocks]) => renderResult(names.get(id), blocks)).join('\n');
}

function renderResult(name: string | undefined, blocks: Block[]): string {
  const text = blocks.map((block) => (block.type === 'text' ? block.text : '[image]')).join('\n');
  return `<tool_result name="${name ?? 'unknown'}">\n${text}\n</tool_result>`;
}

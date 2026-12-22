import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import type { GeminiRequest } from '../gemini.js';

const SYSTEM_ROLE = 3 as vscode.LanguageModelChatMessageRole;

export type Tool = vscode.LanguageModelChatTool;
export type Call = vscode.LanguageModelToolCallPart;
type Result = string | { text: string; tools?: Tool[]; image?: Uint8Array };
/** Runs a tool call. Tools it returns next to the text are there from then on, as when Copilot opens a group of them. */
export type Run = (call: Call) => Result | Promise<Result>;
type Part = vscode.LanguageModelTextPart | vscode.LanguageModelToolResultPart;

/** What the model picker's options are set to. */
export interface Settings {
  permissionMode?: string;
  reasoningEffort?: string;
}

interface Response {
  text: string;
  calls: Call[];
}

/** One chat, sent the way Copilot Chat's agent mode does: the whole conversation every time. */
export class Chat {
  id = randomUUID() as string;
  system = 'You are GitHub Copilot.';
  messages: vscode.LanguageModelChatMessage[] = [];
  settings: Settings = {};
  /** The tool calls and the thinking of the last turn. */
  calls: Call[] = [];
  thinking = '';

  constructor(
    public model: vscode.LanguageModelChat,
    public tools: Tool[] = [],
  ) {}

  /** The user's message and every round of tools until the reply that ends the turn; returns all text of the turn. */
  async ask(content: string | Part[], run: Run = () => 'ok', token?: vscode.CancellationToken): Promise<string> {
    this.messages.push(user(content));
    this.calls = [];
    this.thinking = '';
    let text = '';
    for (;;) {
      const response = await this.send(this.messages, token);
      text += response.text;
      this.calls.push(...response.calls);
      this.messages.push(vscode.LanguageModelChatMessage.Assistant([...(response.text ? [new vscode.LanguageModelTextPart(response.text)] : []), ...response.calls]));
      if (response.calls.length === 0) return text;
      for (const call of response.calls) this.messages.push(user([this.result(call, await run(call))]));
    }
  }

  async send(messages: vscode.LanguageModelChatMessage[], token?: vscode.CancellationToken): Promise<Response> {
    const system = new vscode.LanguageModelChatMessage(SYSTEM_ROLE, this.system);
    // VS Code passes the picker's options on as "configuration".
    const options = { tools: this.tools, modelOptions: { _conversationId: this.id }, configuration: this.settings };
    const response = await this.model.sendRequest([system, ...messages], options, token);
    const reply: Response = { text: '', calls: [] };
    for await (const part of response.stream) {
      if (part instanceof vscode.LanguageModelTextPart) reply.text += part.value;
      else if (part instanceof vscode.LanguageModelToolCallPart) reply.calls.push(part);
      else this.thinking += thinkingOf(part);
    }
    return reply;
  }

  private result(call: Call, result: Result): vscode.LanguageModelToolResultPart {
    const { text, tools = [], image: data } = typeof result === 'string' ? { text: result } : result;
    this.tools = [...this.tools, ...tools];
    return new vscode.LanguageModelToolResultPart(call.callId, [new vscode.LanguageModelTextPart(text), ...(data ? [image(data)] : [])]);
  }
}

export function user(content: string | Part[]): vscode.LanguageModelChatMessage {
  return vscode.LanguageModelChatMessage.User(content);
}

/** An image in the user's message, which the typings of the oldest supported VS Code don't have yet. */
export function image(data: Uint8Array): Part {
  return (vscode as unknown as { LanguageModelDataPart: { image(data: Uint8Array, mimeType: string): Part } }).LanguageModelDataPart.image(data, 'image/png');
}

function thinkingOf(part: unknown): string {
  const Thinking = (vscode as { LanguageModelThinkingPart?: new (...args: never[]) => { value: string | string[] } }).LanguageModelThinkingPart;
  return Thinking && part instanceof Thinking ? [part.value].flat().join('') : '';
}

/** What the model was sent since the last call of this. */
export async function heard(): Promise<GeminiRequest[]> {
  return (await (await fetch(`${process.env.GOOGLE_GEMINI_BASE_URL}/requests`)).json()) as GeminiRequest[];
}

export function tool(name: string, size = 300): Tool {
  const inputSchema = { type: 'object', properties: { path: { type: 'string', description: 'The path.' }, options: { type: 'object' } }, required: ['path'] };
  const description = `${name} does what its name says. `;
  return { name, description: description.padEnd(size - name.length - JSON.stringify(inputSchema).length, 'It has a long story. '), inputSchema };
}

/** As many tools as Copilot's agent mode has, as large as they are there, the terminal by far the largest. */
export function copilotTools(): Tool[] {
  const names = ['read_file', 'create_file', 'replace_string_in_file', 'grep_search', 'file_search', 'semantic_search', 'list_dir', 'get_errors', 'fetch_webpage', 'manage_todo_list'];
  const others = Array.from({ length: 24 }, (_, i) => `copilot_tool_${i}`);
  return [...[...names, ...others].map((name) => tool(name, 1000)), tool('run_in_terminal', 5500)];
}

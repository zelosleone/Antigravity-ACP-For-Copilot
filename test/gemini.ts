import { appendFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

/** What the model answers in one go. */
export interface Step {
  /** Milliseconds until it does. */
  wait?: number;
  /** An HTTP status to fail with instead. */
  fail?: number;
  think?: string;
  say?: string;
  /** Copilot's tools, by Copilot's names. */
  use?: [name: string, args: object][];
  /** Any other function by its own name, whether or not the model was offered it. */
  call?: [name: string, args: object][];
}

interface Part {
  text?: string;
  thought?: boolean;
  functionCall?: { name: string; args: object };
  functionResponse?: { name: string; response: unknown; parts?: Part[] };
  inlineData?: { mimeType: string; data: string };
}

interface Declaration {
  name: string;
  description?: string;
  parametersJsonSchema?: { required?: string[] };
}

export interface GeminiRequest {
  model: string;
  tools: Declaration[];
  contents: { role: string; parts: Part[] }[];
  system: string;
  thinking: unknown;
}

const SCRIPT = 'SCRIPT ';

/** As an argument in a script: the file that the extension last said has the whole of a shortened text. */
export const SAVED_FILE = '(the file named last)';

/** A prompt that has the model below answer with these steps, one after each round of tool results. */
export function script(...steps: Step[]): string {
  return SCRIPT + JSON.stringify(steps);
}

/**
 * Stands in for the Gemini API, so the tests run Google's own server without a Google account or its
 * limits. The user's message says what the model does. It knows Copilot's tools only from the request,
 * like the real one: one that isn't declared there, nor defined in the text, it can't call.
 */
export class Gemini {
  private requests: GeminiRequest[] = [];
  private readonly server = createServer((request, response) => void this.handle(request, response));

  /** Every request goes into the log, with the answer to it. */
  constructor(private readonly log: string) {}

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  stop(): void {
    this.server.close();
    this.server.closeAllConnections();
  }

  // The tests run in another process, so they read what the model was sent from here too.
  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = request.url ?? '';
    const text = await body(request);
    if (path === '/requests') {
      respond(response, this.requests);
      this.requests = [];
    } else if (path.includes(':generateContent') || path.includes(':streamGenerateContent')) {
      await this.generate(path, text, response);
    } else {
      respond(response, path.includes(':countTokens') ? { totalTokens: 1000 } : { models: [] });
    }
  }

  private async generate(path: string, text: string, response: ServerResponse): Promise<void> {
    const request = parse(path, text);
    // The server also has the model name chats and the like, with no tools.
    if (request.tools.length > 0) this.requests.push(request);
    const step = stepOf(request);
    if (step.wait) await sleep(step.wait, undefined, { ref: false });
    // The server hung up meanwhile, as it does when the user stops the chat.
    if (response.destroyed) return;
    if (step.fail) return respond(response, { error: { code: step.fail, message: `Refused with ${step.fail}.`, status: 'INVALID_ARGUMENT' } }, step.fail);
    const parts = partsOf(step, request);
    appendFileSync(this.log, `${JSON.stringify({ request: JSON.parse(text), parts })}\n`);
    const usageMetadata = { promptTokenCount: 1000, candidatesTokenCount: 10, totalTokenCount: 1010 };
    const answer = { candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }], usageMetadata };
    if (path.includes(':stream')) response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(`data: ${JSON.stringify(answer)}\r\n\r\n`);
    else respond(response, answer);
  }
}

function parse(path: string, text: string): GeminiRequest {
  const { contents = [], tools = [], systemInstruction, generationConfig } = JSON.parse(text);
  return {
    model: /models\/([^:]+)/.exec(path)?.[1] ?? '',
    tools: tools.flatMap((group: { functionDeclarations?: Declaration[] }) => group.functionDeclarations ?? []),
    contents,
    system: (systemInstruction?.parts ?? []).map((part: Part) => part.text ?? '').join(''),
    thinking: generationConfig?.thinkingConfig,
  };
}

// Where the model is in the last script it was given.
function stepOf({ contents }: GeminiRequest): Step {
  const last = contents.findLastIndex((content) => content.role === 'user' && textOf(content.parts).includes(SCRIPT));
  if (last < 0) return { say: 'Untitled' };
  const rounds = contents.slice(last + 1).filter((content) => content.parts.some((part) => part.functionCall)).length;
  return steps(textOf(contents[last].parts))[rounds] ?? { say: 'Done.' };
}

function partsOf({ think, say, use = [], call = [] }: Step, request: GeminiRequest): Part[] {
  return [
    ...(think ? [{ text: think, thought: true }] : []),
    ...(say ? [{ text: say }] : []),
    ...use.map(([name, args]) => useOf(name, args, request)),
    ...call.map(([name, args]) => callOf(name, Object.fromEntries(Object.entries(args).map(([key, value]) => [key, value === SAVED_FILE ? savedFile(request) : value])), request)),
  ];
}

// Antigravity has the model sum up what a call does, and refuses one to a tool of that kind without it.
function callOf(name: string, args: object, { tools }: GeminiRequest): Part {
  const required = tools.find((tool) => tool.name === name)?.parametersJsonSchema?.required ?? [];
  return { functionCall: { name, args: required.includes('toolSummary') ? { ...args, toolSummary: 'Working' } : args } };
}

// The last script in the text, which may go on after it.
function steps(text: string): Step[] {
  const start = text.lastIndexOf(SCRIPT) + SCRIPT.length;
  for (let end = text.indexOf(']', start); end >= 0; end = text.indexOf(']', end + 1)) {
    try {
      return JSON.parse(text.slice(start, end + 1)) as Step[];
    } catch {
      // a bracket inside it
    }
  }
  throw new Error(`No script in ${text.slice(start)}`);
}

// A tool with another name than Copilot's says so in its description. Antigravity has a read_file too.
function useOf(tool: string, args: object, request: GeminiRequest): Part {
  const { tools, contents } = request;
  const renamed = ({ description }: Declaration) => description?.includes(`Copilot's ${tool}. `);
  const declared = tools.find((candidate) => candidate.name === `mcp_vscode_${tool}` || renamed(candidate));
  if (declared) return callOf(declared.name, args, request);
  const defined = definitions(contents).findLast((candidate) => candidate.name === tool || renamed(candidate));
  if (defined && tools.some(({ name }) => name === 'call_mcp_tool')) return callOf('call_mcp_tool', { ServerName: 'vscode', ToolName: defined.name, Arguments: args }, request);
  return { text: `I have no tool ${tool}.` };
}

function savedFile({ contents }: GeminiRequest): string | undefined {
  return [...allText(contents).matchAll(/is in the file (.+?)>/g)].at(-1)?.[1];
}

/** The tool definitions the extension put into the text, one JSON object a line. */
export function definitions(contents: GeminiRequest['contents']): Declaration[] {
  return allText(contents).split('\n').filter((line) => line.startsWith('{"name":')).map((line) => JSON.parse(line) as Declaration);
}

// Messages and tool results.
function allText(contents: GeminiRequest['contents']): string {
  return contents.flatMap(({ parts }) => [textOf(parts), ...parts.flatMap((part) => stringsIn(part.functionResponse?.response))]).join('\n');
}

/** Every string in a JSON value. */
export function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return typeof value === 'object' && value !== null ? Object.values(value).flatMap(stringsIn) : [];
}

export function textOf(parts: readonly Part[]): string {
  return parts.map((part) => part.text ?? '').join('');
}

function respond(response: ServerResponse, value: unknown, status = 200): void {
  response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
}

async function body(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

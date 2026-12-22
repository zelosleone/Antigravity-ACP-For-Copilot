import type * as acp from '@agentclientprotocol/sdk';
import { createHash, randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { AgentError, type Agent, type SessionHandler } from './agent.js';
import { errorResult, type Bridge, type BridgeEntry, type CallToolResult, type Tool, type ToolHost } from './bridge.js';
import { asidePrompt, firstPrompt, modeNote, nonEmpty, resultsWithPrompt, seenAfter, textBlocks, toToolResult, type Block, type ChatRequest } from './convert.js';
import { fit, MESSAGE_BYTES, RESULT_BYTES } from './fit.js';
import { saveText, type Toolset } from './home.js';
import { optionOf, type Choice, type Model, type SessionOptions } from './models.js';
import { choose, decide, describe, permits, refusal, type PermissionMode, type Places } from './permissions.js';
import type { Store } from './store.js';
import { Catalog, copilotCall, findTool, keyOf, PREFIX } from './tools.js';

// Quiet time is measured per chat: a chat stays active while any of its sessions (its subagents and
// side requests included) is talking to Antigravity or Copilot.
// Each live session has a process of its own (~120 MB), so only the latest finished chat keeps one for a
// follow-up, for 10 minutes; others resume from the server's disk in half a second when they come back.
const MAX_IDLE_SESSIONS = 1;
const IDLE_MS = 10 * 60 * 1000;
// Nothing mid-turn is ever timed out: a reply can think for as long as it needs, and a tool call or
// subagent can take any time. Mid-turn sessions whose chat has gone silent for 30 minutes are most
// likely left over from a stopped turn, so only those are capped, keeping the two most recent.
const PARKED_MS = 30 * 60 * 1000;
const MAX_PARKED_SESSIONS = 2;
// Antigravity runs its calls one after another and waits on a tool's permission until Copilot has run it,
// so nothing more can arrive after a call; this only lets events already on their way land in the same response.
const SETTLE_MS = 50;
// Copilot ends an autopilot turn with its task_complete tool. Gemini tends to call it without having
// written any answer, so the user sees nothing but the summary. Each autopilot turn ends with a
// reminder (answering first saves a round trip), and a bare call that still comes first goes back to
// the model with UNANSWERED instead of to Copilot.
const TASK_COMPLETE = 'task_complete';
const REMINDER: Block = {
  type: 'text',
  text: `<reminder>Write your reply to the user as message text before calling ${PREFIX}${TASK_COMPLETE}; the user sees only that text.</reminder>`,
};
const UNANSWERED =
  'Not done yet: the user has not seen any reply from you in this turn. Write your answer to the user as message text, then call task_complete again.';
// A closed session stays on the server's disk (a week), so its chat can resume it instead of replaying.
const SAVED_KEY = 'antigravityAcp.savedSessions';
const SAVED_MS = 7 * 24 * 60 * 60 * 1000;
const CANCELLED: acp.RequestPermissionResponse = { outcome: { outcome: 'cancelled' } };

type Progress = vscode.Progress<vscode.LanguageModelResponsePart>;
type State = 'busy' | 'awaiting' | 'idle' | 'closed';
type Event =
  | { type: 'text'; text: string }
  | { type: 'thought'; text: string }
  | { type: 'call'; id: string; name: string; input: object }
  | { type: 'end'; stopReason: acp.StopReason }
  | { type: 'error'; error: Error };

export interface SessionSettings {
  choice: Choice;
  tools: readonly vscode.LanguageModelChatTool[];
  mode: PermissionMode;
}

export interface SessionContext {
  /** The server with the built-in tools the current permission mode calls for. */
  agent: Agent;
  bridge: Bridge;
  /** Antigravity works in this folder, so it should match Copilot's workspace. */
  cwd: string;
  system: string;
  conversation?: string;
  log: vscode.LogOutputChannel;
  /** The context window the server reported for a model. */
  onWindow(model: string, size: number): void;
}

/** A Copilot tool call handed over to Copilot, waiting for its result. */
interface Pending {
  deliver(result: CallToolResult): void;
  cancel(): void;
}

/** Where a chat's session stood when it last finished a reply. */
interface Saved {
  id: string;
  responses: number;
  lastText: string;
  cwd: string;
  mode: PermissionMode;
  toolset: Toolset;
  at: number;
}

type CopilotCall = NonNullable<ReturnType<typeof copilotCall>>;

/**
 * One ACP session per Copilot conversation, inside the shared server. Antigravity asks permission
 * before each of Copilot's tools; the reply hands that call to Copilot and the permission stays open
 * until Copilot's next request brings the result. Then the call is allowed and answered at once, so
 * Antigravity's own three-minute limit on tool calls never comes into play.
 */
export class Session implements SessionHandler, ToolHost {
  id = '';
  state: State = 'busy';
  responses = 0;
  lastCalls: string[] = [];
  lastText = '';
  lastActive = Date.now();
  private settings: SessionSettings;
  /** The server's settings for this session: its models, their efforts and the ones it is on. */
  private options: SessionOptions;
  private readonly key?: string;
  private readonly catalog = new Catalog();
  private readonly inbox = new Inbox<Event>();
  private readonly pending = new Map<string, Pending>();
  private readonly ready: { name: string; key: string; result: CallToolResult }[] = [];
  private readonly shown = new Set<string>();
  private used = 0;
  private entry?: BridgeEntry;
  private oneShot = false;
  /** Whether this turn has brought nothing yet, has shown the user any text, and has had a bare task_complete sent back. */
  private turn = { empty: true, answered: false, reminded: false };

  constructor(
    private readonly context: SessionContext,
    settings: SessionSettings,
    private readonly saved: SavedSessions,
    private readonly spares: Spares,
  ) {
    this.settings = settings;
    // A chat's subagents share its id but not its system prompt.
    if (context.conversation) this.key = `${context.conversation}|${createHash('sha256').update(context.system).digest('hex').slice(0, 16)}`;
  }

  get conversation(): string | undefined {
    return this.context.conversation;
  }

  /**
   * Whether this session already holds everything in the request except its new tail. A permission mode
   * with other built-in tools needs a session on the other server, from the next turn on.
   */
  continues(request: ChatRequest, { agent, conversation }: SessionContext): boolean {
    // Only the chat's id tells for sure that the request is this chat, a few messages later.
    const seen = conversation && conversation === this.conversation ? seenAfter(request, this.responses) : request;
    if (request.fork || !this.sameChat(seen, conversation)) return false;
    return seen.results ? this.awaits(seen) : this.idleAfter(seen) && agent === this.context.agent;
  }

  /** Whether this session has the chat a side request belongs to, whatever it is doing at the moment. */
  covers({ system, assistantCount }: ChatRequest, { agent, conversation }: SessionContext): boolean {
    const sameChat = conversation !== undefined && conversation === this.conversation && system === this.context.system;
    return this.id !== '' && agent === this.context.agent && sameChat && this.responses >= assistantCount;
  }

  /** Whether the request brings the results this session waits on. */
  awaits(request: ChatRequest): boolean {
    const answered = this.lastCalls.every((id) => request.results?.has(id));
    return this.state === 'awaiting' && answered && sameIds(this.lastCalls, request.lastCalls);
  }

  /** Resumes the session this chat finished its last reply in, if the server kept it; else opens one that replays the history. */
  async begin(request: ChatRequest): Promise<void> {
    const saved = this.savedFor(request);
    this.saved.put(this.key, undefined);
    const resumed = saved !== undefined && (await this.join(saved.id, await this.context.bridge.add()));
    if (!resumed) await this.open(request);
    await this.adjust();
    // A replayed or resumed history already holds this many replies, so the next request counts on from here.
    this.responses = request.assistantCount;
    // Nothing ever follows up on a request with no chat and no tools (other extensions' one-off calls), so
    // its session goes as soon as it has answered.
    this.oneShot = !this.context.conversation && this.settings.tools.length === 0;
    if (resumed) this.send([...this.notes(saved.mode), ...nonEmpty(seenAfter(request, saved.responses).prompt)]);
    else this.send(firstPrompt(request, this.settings.mode, this.catalog.news(this.settings.tools)));
  }

  /** Answers a side request, which nothing follows up on either: in a copy of the chat's session, open or saved, else like a new chat. */
  async beginAside(request: ChatRequest, origin: Session | undefined): Promise<void> {
    this.oneShot = true;
    const source = origin ?? this.savedFor(request);
    const copied = source !== undefined && (await this.join(source.id, await this.context.bridge.add(), true));
    if (!copied) await this.open(request);
    await this.adjust();
    this.send(copied ? asidePrompt(seenAfter(request, source.responses)) : firstPrompt(request, this.settings.mode, ''));
  }

  /** Continues a turn with its tool results, or takes a new one. */
  async resume(request: ChatRequest, settings: SessionSettings): Promise<void> {
    this.state = 'busy';
    this.lastActive = Date.now();
    this.saved.put(this.key, undefined);
    const { results, prompt } = seenAfter(request, this.responses);
    this.responses = request.assistantCount;
    this.context.log.info(`${settings.choice.model}: continuing with ${results ? 'tool results' : 'a new turn'}`);
    const { mode, choice } = this.settings;
    // The model stays the same until the turn ends.
    this.settings = results ? { ...settings, choice } : settings;
    if (results) return this.deliver(resultsWithPrompt(results, [...this.notes(mode), ...prompt]));
    await this.adjust();
    this.send([...this.notes(mode), ...nonEmpty(prompt)]);
  }

  /** Streams one Copilot response: until Antigravity waits on one of Copilot's tools or its turn ends. */
  async respond(progress: Progress, token: vscode.CancellationToken): Promise<void> {
    const reply = new Reply(progress);
    const cancel = token.onCancellationRequested(() => this.close());
    if (token.isCancellationRequested) this.close();
    try {
      while (!reply.done) reply.handle(await this.inbox.next(reply.calls.length > 0 ? SETTLE_MS : undefined));
      if (this.isClosed()) throw new AgentError('The Antigravity session ended before finishing the reply.');
      if (this.turn.empty) throw new AgentError("Antigravity ended the turn without any reply. Its own log may say why: it's in the antigravity-cli/log folder of the extension's storage.");
    } catch (error) {
      this.close();
      throw error;
    } finally {
      cancel.dispose();
    }
    this.settle(reply, progress);
  }

  close(): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    for (const pending of this.pending.values()) pending.cancel();
    this.pending.clear();
    this.inbox.end();
    this.entry?.remove();
    if (this.id) void this.context.agent.closeSession(this.id);
  }

  // ACP side: what Antigravity says and asks.

  update(update: acp.SessionUpdate): void {
    this.lastActive = Date.now();
    if (update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk') this.say(update.sessionUpdate === 'agent_message_chunk' ? 'text' : 'thought', update.content);
    else if (update.sessionUpdate === 'usage_update') this.measure(update.used, update.size);
    else if (update.sessionUpdate === 'config_option_update') this.options = update.configOptions;
    else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') this.follow(update);
  }

  async permission(request: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> {
    this.lastActive = Date.now();
    const call = copilotCall(request.toolCall, this.settings.tools);
    if (!call) return this.own(request);
    if (!call.tool) return this.answer(request, call, `Copilot has no tool named ${call.name}.`);
    if (call.tool.name !== TASK_COMPLETE || this.turn.answered || this.turn.reminded) return this.handOver(request, call, call.tool.name);
    this.turn.reminded = true;
    this.context.log.info('task_complete came before any answer; asking for the answer first');
    return this.answer(request, call, UNANSWERED);
  }

  exited(error: Error): void {
    this.push({ type: 'error', error });
    this.close();
  }

  // MCP side: Copilot's tools as Antigravity sees them.

  // Read whenever the server opens or resumes the session.
  tools(): Tool[] {
    return this.catalog.list(this.settings.tools, this.context.agent.skills);
  }

  // Normally the result is already here, delivered before the permission was granted.
  call(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
    const result = this.takeReady(name, keyOf(args));
    if (result) return Promise.resolve(result);
    const tool = findTool(name, this.settings.tools);
    if (!tool) return Promise.resolve(errorResult(`Copilot has no tool named ${name}.`));
    // A call that skipped the permission round goes to Copilot from here instead.
    const id = randomUUID();
    this.push({ type: 'call', id, name: tool.name, input: args });
    return new Promise((resolve) => this.pending.set(id, { deliver: resolve, cancel: () => resolve(errorResult('The session ended before this tool ran.')) }));
  }

  // The session prepared in the background if there is one, even one still being made, else a new one.
  private async open(request: ChatRequest): Promise<void> {
    const { agent, cwd, log } = this.context;
    const kind = request.fork ? 'one-off session for compaction' : 'session';
    const spare = await this.spares.take(agent, cwd)?.catch(() => undefined);
    const prepared = spare !== undefined && (await this.join(spare.id, spare.entry));
    log.info(`${this.settings.choice.model}: new ${kind}${prepared ? ' (prepared)' : ''}, replaying ${request.history.length} earlier messages`);
    if (prepared) return;
    const entry = this.attach(await this.context.bridge.add());
    const created = await agent.newSession(cwd, [entry.server], this);
    this.id = created.sessionId;
    this.options = created.configOptions;
  }

  // Takes over a session the server has open or on its disk, or a copy of it; false when it doesn't have it anymore.
  private async join(id: string, entry: BridgeEntry, copy = false): Promise<boolean> {
    const { agent, cwd, log } = this.context;
    const servers = [this.attach(entry).server];
    try {
      const joined = copy ? await agent.forkSession(id, cwd, servers, this) : { sessionId: id, ...(await agent.resumeSession(id, cwd, servers, this)) };
      this.id = joined.sessionId;
      this.options = joined.configOptions;
    } catch (error) {
      entry.remove();
      log.warn(`Session ${id} could not be ${copy ? 'copied' : 'resumed'}: ${String(error)}`);
      return false;
    }
    log.info(`${copy ? 'Copied' : 'Resumed'} session ${id}`);
    return true;
  }

  private attach(entry: BridgeEntry): BridgeEntry {
    this.entry = entry;
    entry.attach(this);
    return entry;
  }

  // Before a turn. The server only reads Copilot's tools when it opens or resumes a session, so a changed
  // list (tools turned on or off) has it resume the open one. In the middle of a turn that would end the turn.
  private async adjust(): Promise<void> {
    const { agent, cwd } = this.context;
    if (this.entry && this.catalog.outdated(this.settings.tools, agent.skills)) {
      this.options = (await agent.resumeSession(this.id, cwd, [this.entry.server], this)).configOptions;
    }
    this.options = await agent.select(this.id, this.options, this.settings.choice);
  }

  // What the model has to know before the user's words: a changed permission mode, as far as this
  // session's built-in tools go along with it, and tools it can't see otherwise.
  private notes(previous: PermissionMode): Block[] {
    const { mode, tools } = this.settings;
    const switched = mode !== previous && this.context.agent.toolset === 'antigravity';
    return [...(switched ? [modeNote(mode)] : []), ...textBlocks(this.catalog.news(tools))];
  }

  private measure(used: number, size: number): void {
    this.used = used;
    const model = optionOf(this.options, 'model')?.current;
    if (model && size > 0) this.context.onWindow(model, size);
  }

  private savedFor(request: ChatRequest): Saved | undefined {
    const saved = this.key ? this.saved.get(this.key) : undefined;
    if (!saved || saved.cwd !== this.context.cwd || saved.toolset !== this.context.agent.toolset) return undefined;
    return endsWith(seenAfter(request, saved.responses), saved) ? saved : undefined;
  }

  // Antigravity's own tools, as the permission mode has it.
  private async own(request: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> {
    const { mode } = this.settings;
    const { toolCall } = request;
    const response = await decide(request, mode, this.places);
    const allowed = permits(request, response);
    this.context.log.info(`Antigravity's own tool (${mode}), ${allowed ? 'allowed' : 'refused'}: ${toolCall.title ?? toolCall.name}`);
    if (!allowed) this.line(refusal(toolCall, this.places));
    // A command can take long, so it shows from its start.
    else if (toolCall.kind === 'execute') this.show(toolCall);
    return response;
  }

  // Antigravity's own tools show in the chat once they have run; Copilot's show as Copilot tool calls instead.
  private follow(call: acp.ToolCallUpdate): void {
    if (call.status === 'completed' || call.name === 'ask_question') this.show(call);
  }

  private show(call: acp.ToolCallUpdate): void {
    if (this.shown.has(call.toolCallId) || copilotCall(call, [])) return;
    this.shown.add(call.toolCallId);
    const text = describe(call, this.places);
    if (text) this.line(text);
  }

  private line(text: string): void {
    this.push({ type: 'text', text: `\n\n${text}\n\n` });
  }

  private get places(): Places {
    return { workspace: this.context.cwd, home: this.context.agent.home };
  }

  private say(type: 'text' | 'thought', content: acp.ContentBlock): void {
    if (content.type !== 'text') return;
    if (type === 'text' && content.text.trim()) this.turn.answered = true;
    this.push({ type, text: content.text });
  }

  // Allowed, but answered here: Copilot never sees the call.
  private answer(request: acp.RequestPermissionRequest, { name, input }: CopilotCall, text: string): acp.RequestPermissionResponse {
    this.ready.push({ name, key: keyOf(input), result: errorResult(text) });
    return choose(request, 'allow_once');
  }

  private handOver(request: acp.RequestPermissionRequest, { name, input }: CopilotCall, tool: string): Promise<acp.RequestPermissionResponse> {
    const id = request.toolCall.toolCallId;
    this.push({ type: 'call', id, name: tool, input });
    return new Promise((resolve) => {
      const deliver = (result: CallToolResult) => {
        this.ready.push({ name, key: keyOf(input), result });
        resolve(choose(request, 'allow_once'));
      };
      this.pending.set(id, { deliver, cancel: () => resolve(CANCELLED) });
    });
  }

  // The result of exactly this call, else of the only other call to this tool: the server may tidy up the arguments.
  private takeReady(name: string, key: string): CallToolResult | undefined {
    const match = this.ready.find((entry) => entry.name === name && entry.key === key) ?? this.ready.find((entry) => entry.name === name);
    if (match) this.ready.splice(this.ready.indexOf(match), 1);
    return match?.result;
  }

  private deliver(results: Map<string, Block[]>): void {
    for (const [id, blocks] of results) {
      this.pending.get(id)?.deliver(toToolResult(this.fitted(blocks, RESULT_BYTES)));
      this.pending.delete(id);
    }
  }

  // A new turn: the user has seen nothing of it yet.
  private send(prompt: Block[]): void {
    this.turn = { empty: true, answered: false, reminded: false };
    const autopilot = this.settings.tools.some((tool) => tool.name === TASK_COMPLETE);
    this.context.agent.prompt(this.id, this.fitted(autopilot ? [...prompt, REMINDER] : prompt, MESSAGE_BYTES)).then(
      (response) => this.push({ type: 'end', stopReason: response.stopReason }),
      (error: unknown) => this.push({ type: 'error', error: error instanceof Error ? error : new Error(String(error)) }),
    );
  }

  private fitted(blocks: Block[], room: number): Block[] {
    return fit(blocks, room, (text) => saveText(this.context.agent.home, text));
  }

  private push(event: Event): void {
    this.lastActive = Date.now();
    if (event.type !== 'end') this.turn.empty = false;
    this.inbox.push(event);
  }

  // Asked across an await, where the state may have changed.
  private isClosed(): boolean {
    return this.state === 'closed';
  }

  private sameChat(request: ChatRequest, conversation: string | undefined): boolean {
    const sameConversation = !conversation || !this.conversation || conversation === this.conversation;
    return sameConversation && this.context.system === request.system && this.responses === request.assistantCount;
  }

  private idleAfter(request: ChatRequest): boolean {
    return this.state === 'idle' && endsWith(request, this);
  }

  private settle(reply: Reply, progress: Progress): void {
    this.responses++;
    this.lastCalls = reply.calls;
    this.lastText = reply.text;
    this.lastActive = Date.now();
    this.state = reply.calls.length > 0 ? 'awaiting' : 'idle';
    // Copilot reads this data part to drive its context window indicator.
    if (this.used > 0) reportUsage(progress, this.used);
    if (this.state !== 'idle') return;
    if (this.oneShot) return this.close();
    const { cwd, agent } = this.context;
    this.saved.put(this.key, { id: this.id, responses: this.responses, lastText: this.lastText, cwd, mode: this.settings.mode, toolset: agent.toolset, at: Date.now() });
  }
}

/** One Copilot response, built from Antigravity's events. */
class Reply {
  text = '';
  readonly calls: string[] = [];
  done = false;

  constructor(private readonly progress: Progress) {}

  /** No event means the session went quiet after a tool call, or closed. */
  handle(event: Event | undefined): void {
    if (!event || event.type === 'end') {
      this.done = true;
    } else if (event.type === 'text') {
      this.text += event.text;
      this.progress.report(new vscode.LanguageModelTextPart(event.text));
    } else if (event.type === 'thought') {
      const part = thinkingPart(event.text);
      if (part) this.progress.report(part);
    } else if (event.type === 'call') {
      this.calls.push(event.id);
      this.progress.report(new vscode.LanguageModelToolCallPart(event.id, event.name, event.input));
    } else {
      throw event.error;
    }
  }
}

/** Where each chat's sessions stood when they last finished a reply, kept across windows and restarts. */
class SavedSessions {
  constructor(private readonly store: Store) {}

  get(key: string): Saved | undefined {
    return this.all()[key];
  }

  put(key: string | undefined, saved: Saved | undefined): void {
    if (!key || (!saved && !this.get(key))) return;
    const now = Date.now();
    const kept = Object.entries(this.all()).filter(([other, entry]) => other !== key && now - entry.at < SAVED_MS);
    this.store.set(SAVED_KEY, Object.fromEntries(saved ? [...kept, [key, saved]] : kept));
  }

  private all(): Record<string, Saved> {
    return this.store.get<Record<string, Saved>>(SAVED_KEY, {});
  }
}

/** A session made ahead of time, waiting for the next new chat or subagent to take it over. */
interface Spare {
  id: string;
  entry: BridgeEntry;
}

/** Where the next chat will most likely work, and on which server. */
export interface SpareSetup {
  agent: Agent;
  bridge: Bridge;
  cwd: string;
}

interface Next extends SpareSetup {
  ready: Promise<Spare>;
}

/**
 * Keeps one session ready, so a new chat skips creating one (half a second). Making it reads the
 * account's current models from the server too.
 */
class Spares {
  private next?: Next;

  constructor(private readonly onModels: (models: Model[]) => void) {}

  /** The spare for this folder and server, made unless there is one; `fresh` always makes a new one, for the current models. */
  prepare(setup: SpareSetup, fresh: boolean): Promise<Spare> {
    if (!fresh && this.next && this.fits(setup)) return this.next.ready;
    this.close();
    const next = { ...setup } as Next;
    this.next = next;
    // One that failed, or lost its server, is forgotten, so the next chat makes its own.
    const forget = () => {
      if (this.next === next) this.next = undefined;
    };
    next.ready = this.make(setup, forget);
    next.ready.catch(forget);
    return next.ready;
  }

  /** The spare for this folder and server, taken over even while it is still being made. */
  take(agent: Agent, cwd: string): Promise<Spare> | undefined {
    if (!this.next || !this.fits({ agent, cwd })) return undefined;
    const { ready } = this.next;
    this.next = undefined;
    return ready;
  }

  close(): void {
    const next = this.next;
    this.next = undefined;
    void next?.ready.then(
      (spare) => {
        spare.entry.remove();
        return next.agent.closeSession(spare.id);
      },
      () => undefined,
    );
  }

  private fits({ agent, cwd }: Pick<SpareSetup, 'agent' | 'cwd'>): boolean {
    return this.next?.agent === agent && this.next.cwd === cwd;
  }

  // Until a chat takes it over it only waits.
  private async make({ agent, bridge, cwd }: SpareSetup, gone: () => void): Promise<Spare> {
    const entry = await bridge.add();
    const exited = () => {
      entry.remove();
      gone();
    };
    const waiting: SessionHandler = { update: () => undefined, permission: async () => CANCELLED, exited };
    try {
      const { sessionId: id, configOptions } = await agent.newSession(cwd, [entry.server], waiting);
      this.onModels(await agent.readModels(id, configOptions));
      return { id, entry };
    } catch (error) {
      entry.remove();
      throw error;
    }
  }
}

/** Live conversations, most recent first. Each has a process of its own (~120 MB), so keep few. */
export class Sessions implements vscode.Disposable {
  private sessions: Session[] = [];
  private readonly saved: SavedSessions;
  private readonly spares: Spares;
  private readonly timer = setInterval(() => this.sweep(), 60_000);

  constructor(store: Store, onModels: (models: Model[]) => void) {
    this.saved = new SavedSessions(store);
    this.spares = new Spares(onModels);
    this.timer.unref();
  }

  /** Continues the live session that holds this conversation, or opens one (resumed, prepared or new). */
  async open(request: ChatRequest, settings: SessionSettings, context: SessionContext): Promise<Session> {
    const live = this.sessions.find((session) => session.continues(request, context));
    const session = live ?? new Session(context, settings, this.saved, this.spares);
    // All of these mark the session busy before their first await, so the sweep below spares it.
    const ready = live ? live.resume(request, settings) : this.begin(session, request, context);
    this.sessions = [session, ...this.sessions.filter((other) => other !== session)];
    this.sweep();
    try {
      await ready;
    } catch (error) {
      session.close();
      throw error;
    }
    this.prepare(context).catch((error: unknown) => context.log.warn(`Preparing a session failed: ${String(error)}`));
    return session;
  }

  /** Makes a session ahead of time for the next new chat, unless there is one; `fresh` makes a new one anyway, which reads the current models. */
  async prepare({ agent, bridge, cwd }: SpareSetup, fresh = false): Promise<void> {
    await this.spares.prepare({ agent, bridge, cwd }, fresh);
  }

  /** Whether a chat is mid-turn: replying, or waiting on a Copilot tool that may still be running. */
  running(): boolean {
    const now = Date.now();
    const chats = chatActivity(this.sessions);
    return this.sessions.some((session) => session.state === 'busy' || (session.state === 'awaiting' && quietMs(session, chats, now) < PARKED_MS));
  }

  closeAll(): void {
    for (const session of this.sessions) session.close();
    this.sessions = [];
    this.spares.close();
  }

  dispose(): void {
    clearInterval(this.timer);
    this.closeAll();
  }

  private begin(session: Session, request: ChatRequest, context: SessionContext): Promise<void> {
    if (request.fork) return session.beginAside(request, this.sessions.find((other) => other.covers(request, context)));
    // Once Copilot has compacted a chat, it goes on in a new session; the one that still waits on the same calls has had its day.
    for (const other of this.sessions) if (other.awaits(request)) other.close();
    return session.begin(request);
  }

  private sweep(): void {
    const now = Date.now();
    const chats = chatActivity(this.sessions);
    let idle = 0;
    let parked = 0;
    for (const session of this.sessions) {
      const quiet = quietMs(session, chats, now);
      if (session.state === 'idle') idle++;
      if (session.state === 'awaiting' && quiet > PARKED_MS) parked++;
      if (expired(session.state, quiet, idle, parked)) session.close();
    }
    this.sessions = this.sessions.filter((session) => session.state !== 'closed');
  }
}

/** A prompt-side queue that a reply drains; next() gives up after `timeoutMs`, or once ended. */
class Inbox<T> {
  private readonly items: T[] = [];
  private wake?: () => void;
  private ended = false;

  push(item: T): void {
    this.items.push(item);
    this.wake?.();
  }

  end(): void {
    this.ended = true;
    this.wake?.();
  }

  async next(timeoutMs?: number): Promise<T | undefined> {
    if (this.items.length === 0 && !this.ended) {
      await new Promise<void>((resolve) => {
        this.wake = resolve;
        if (timeoutMs !== undefined) setTimeout(resolve, timeoutMs);
      });
      this.wake = undefined;
    }
    return this.items.shift();
  }
}

// Copilot's context window indicator reads usage from a data part, where VS Code has them.
function reportUsage(progress: Progress, used: number): void {
  const Part = (vscode as { LanguageModelDataPart?: { json(value: object, mime: string): vscode.LanguageModelResponsePart } }).LanguageModelDataPart;
  if (Part) progress.report(Part.json({ prompt_tokens: used, completion_tokens: 0, total_tokens: used }, 'usage'));
}

// Gemini's thinking, where VS Code offers a part for it (not yet in the stable typings).
function thinkingPart(text: string): vscode.LanguageModelResponsePart | undefined {
  const Part = (vscode as { LanguageModelThinkingPart?: new (value: string) => vscode.LanguageModelResponsePart }).LanguageModelThinkingPart;
  return Part ? new Part(text) : undefined;
}

// Whether the chat's last reply is the one a session ended its last turn with.
function endsWith({ assistantCount, lastCalls, lastText }: ChatRequest, session: Pick<Saved, 'responses' | 'lastText'>): boolean {
  return assistantCount === session.responses && lastCalls.length === 0 && lastText.trim() === session.lastText.trim();
}

// Each chat's latest activity across its sessions; sessions without a chat id stand alone.
function chatActivity(sessions: Session[]): Map<string | undefined, number> {
  const chats = new Map<string | undefined, number>();
  for (const { conversation, lastActive } of sessions) {
    if (conversation) chats.set(conversation, Math.max(chats.get(conversation) ?? 0, lastActive));
  }
  return chats;
}

function quietMs(session: Session, chats: Map<string | undefined, number>, now: number): number {
  return now - (chats.get(session.conversation) ?? session.lastActive);
}

// Ranks count finished and parked sessions, most recent first. Busy sessions are never closed here.
function expired(state: State, quietMs: number, idleRank: number, parkedRank: number): boolean {
  if (state === 'idle') return idleRank > MAX_IDLE_SESSIONS || quietMs > IDLE_MS;
  return state === 'awaiting' && quietMs > PARKED_MS && parkedRank > MAX_PARKED_SESSIONS;
}

function sameIds(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id) => b.includes(id));
}

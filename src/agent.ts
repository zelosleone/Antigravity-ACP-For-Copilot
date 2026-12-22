import type * as acp from '@agentclientprotocol/sdk';
import { spawn, type ChildProcess } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { homeArgs, prepareHome, type Toolset } from './home.js';
import { currentModel, optionOf, type Choice, type Model, type SessionOptions } from './models.js';
import { killTree, reapOrphans, trackServer, versionsInUse } from './processes.js';
import { Connection, METHOD_NOT_FOUND, RpcError } from './rpc.js';
import { checkedRelease, installedServers, installServer, keepWorking, markFailed, type Server } from './runtime.js';

const PROTOCOL_VERSION = 1;
// The server answers within a second; its first launch can wait on an antivirus scan of the whole executable.
const START_MS = 120_000;
const AUTH_REQUIRED = -32000;
// The server lists each skill to the model with its name, description and path; it only reports the first two.
const SKILL_PATH_CHARS = 160;
// It reports them right after opening a session.
const SKILLS_MS = 2000;
const CANCELLED: acp.RequestPermissionResponse = { outcome: { outcome: 'cancelled' } };

export class AgentError extends Error {
  constructor(
    message: string,
    readonly signedOut = false,
  ) {
    super(message);
  }
}

/** What one ACP session hears from the server. */
export interface SessionHandler {
  update(update: acp.SessionUpdate): void;
  permission(request: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse>;
  exited(error: Error): void;
}

interface Running {
  child: ChildProcess;
  connection: Connection;
  server: Server;
  authMethods: acp.AuthMethod[];
}

/**
 * Google's ACP server with one set of its built-in tools, shared by every chat in this window that uses
 * that set. It runs each session in a process of its own.
 */
export class Agent implements vscode.Disposable {
  /** The sizes of the project's and the user's skills in the prompt, where they share room with the tools. */
  skills: readonly number[] = [];
  private onSkills?: () => void;
  private readonly skillsKnown = new Promise<void>((resolve) => (this.onSkills = resolve));
  private running?: Promise<Running>;
  private live?: Running;
  private readonly handlers = new Map<string, SessionHandler>();

  constructor(
    private readonly storage: string,
    private readonly version: string,
    readonly toolset: Toolset,
    /** The folder the window works in. */
    private readonly cwd: () => string,
    private readonly log: vscode.LogOutputChannel,
  ) {}

  get serverVersion(): string | undefined {
    return this.live?.server.version ?? installedServers(this.runtimeDir, this.version)[0]?.version;
  }

  /** The server's own Antigravity home: its settings, sign-in and saved sessions. */
  get home(): string {
    return join(this.storage, 'home');
  }

  /** Whether the server is running or starting. */
  get started(): boolean {
    return this.running !== undefined;
  }

  /** Whether the server is running for nothing: no session open, and no call it still has to answer. */
  get unused(): boolean {
    return this.live !== undefined && this.handlers.size === 0 && !this.live.connection.waiting;
  }

  /** Opens a session. By the time the first one is returned, the skills are known too. */
  async newSession(cwd: string, mcpServers: acp.McpServer[], handler: SessionHandler): Promise<acp.NewSessionResponse> {
    const session = await this.request<acp.NewSessionResponse>('session/new', { cwd, mcpServers });
    this.handlers.set(session.sessionId, handler);
    await within(this.skillsKnown, SKILLS_MS, 'The server listed no commands.').catch((error: unknown) => this.log.warn(String(error)));
    return session;
  }

  /**
   * Reopens a saved session with its full history, after it was closed or the server restarted. For a
   * session that is still open this only hands it to `handler` and reads its tool list again, in milliseconds.
   */
  async resumeSession(sessionId: string, cwd: string, mcpServers: acp.McpServer[], handler: SessionHandler): Promise<acp.ResumeSessionResponse> {
    this.handlers.set(sessionId, handler);
    try {
      return await this.request<acp.ResumeSessionResponse>('session/resume', { sessionId, cwd, mcpServers });
    } catch (error) {
      this.handlers.delete(sessionId);
      throw error;
    }
  }

  /** Opens a copy of a session, with everything in it so far, even in the middle of a turn; the session itself goes on. */
  async forkSession(sessionId: string, cwd: string, mcpServers: acp.McpServer[], handler: SessionHandler): Promise<acp.ForkSessionResponse> {
    const session = await this.request<acp.ForkSessionResponse>('session/fork', { sessionId, cwd, mcpServers });
    this.handlers.set(session.sessionId, handler);
    return session;
  }

  prompt(sessionId: string, prompt: acp.ContentBlock[]): Promise<acp.PromptResponse> {
    return this.request('session/prompt', { sessionId, prompt });
  }

  /** Puts a session on a model and effort, changing only what differs. Returns its options from then on. */
  async select(sessionId: string, options: SessionOptions, { model, effort }: Choice): Promise<SessionOptions> {
    const onModel = await this.setOption(sessionId, options, 'model', model);
    return this.setOption(sessionId, onModel, 'thought_level', effort);
  }

  /** Every model with its efforts. The server only lists the efforts of a session's current model, so each gets a turn in this one. */
  async readModels(sessionId: string, options: SessionOptions): Promise<Model[]> {
    const models: Model[] = [];
    for (const { id } of optionOf(options, 'model')?.values ?? [{ id: '' }]) {
      options = await this.setOption(sessionId, options, 'model', id);
      models.push(currentModel(options));
    }
    return models;
  }

  /** Stops whatever the session is doing and its process; the server can still resume it from disk. */
  async closeSession(sessionId: string): Promise<void> {
    this.handlers.delete(sessionId);
    if (!this.live) return;
    this.live.connection.notify('session/cancel', { sessionId });
    // A server stopped meanwhile took the session with it.
    await this.live.connection.request('session/close', { sessionId }).catch((error: unknown) => this.live && this.log.warn(`Closing a session failed: ${String(error)}`));
  }

  /** The sign-in method to use: the given one while the server offers it, else its Google one, else its first. */
  async signInMethod(preferred: string): Promise<string> {
    const { authMethods } = await this.warm();
    if (authMethods.some((method) => method.id === preferred)) return preferred;
    return (authMethods.find((method) => /google/i.test(method.name)) ?? authMethods[0])?.id ?? preferred;
  }

  async authenticate(methodId: string): Promise<void> {
    await this.request('authenticate', { methodId });
  }

  async logout(): Promise<void> {
    await this.request('logout', {});
  }

  /** Stops the server and ends its sessions; the next call starts a fresh one. */
  restart(): void {
    const { running, live } = this;
    if (live) this.stop(live.child);
    // One still starting is stopped as soon as it is up.
    else void running?.then(({ child }) => this.stop(child), () => undefined);
    this.ended(new AgentError("Antigravity's ACP server was restarted."));
  }

  dispose(): void {
    this.restart();
  }

  private async setOption(sessionId: string, options: SessionOptions, category: 'model' | 'thought_level', value: string): Promise<SessionOptions> {
    const option = optionOf(options, category);
    if (!option || !value || option.current === value) return options;
    const response = await this.request<acp.SetSessionConfigOptionResponse>('session/set_config_option', { sessionId, configId: option.configId, value });
    return response.configOptions;
  }

  // Starts the server if it isn't running; every call above goes through here.
  private warm(): Promise<Running> {
    if (this.running) return this.running;
    const running = this.start();
    this.running = running;
    // Unless it was stopped meanwhile (see restart).
    const settle = (live: Running | undefined) => {
      if (this.running !== running) return;
      this.live = live;
      if (!live) this.running = undefined;
    };
    running.then(settle, () => settle(undefined));
    return running;
  }

  // A sign-in error is marked as such.
  private async request<T>(method: string, params: object): Promise<T> {
    const { connection } = await this.warm();
    try {
      return await connection.request<T>(method, params);
    } catch (error) {
      throw error instanceof RpcError && error.code === AUTH_REQUIRED ? new AgentError(error.message, true) : error;
    }
  }

  private get runtimeDir(): string {
    return join(this.storage, 'runtime');
  }

  private get pidDir(): string {
    return join(this.storage, 'servers');
  }

  private async start(): Promise<Running> {
    await reapOrphans(this.pidDir);
    const servers = installedServers(this.runtimeDir, this.version);
    if (servers.length === 0) servers.push(await this.install());
    // A newer release that passed the checks, if any, is fetched in the background and tried first from the next start.
    void this.fetchServer().catch((error: unknown) => this.log.warn(`Update check failed: ${String(error)}`));
    return this.startFirst(servers);
  }

  // A release that doesn't start, or speaks another protocol, falls back to the one before it.
  private async startFirst([server, ...older]: Server[]): Promise<Running> {
    try {
      const running = await this.launch(server);
      keepWorking(this.runtimeDir, server.version, versionsInUse(this.pidDir));
      return running;
    } catch (error) {
      if (older.length === 0) throw error;
      markFailed(this.runtimeDir, server.version, this.version);
      this.log.warn(`Antigravity's ACP server ${server.version} didn't start, so ${older[0].version} runs instead: ${String(error)}`);
      return this.startFirst(older);
    }
  }

  private async launch(server: Server): Promise<Running> {
    const started = Date.now();
    prepareHome(this.home);
    // The server would otherwise replace its own executable with releases nobody has checked.
    const env = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
    // It takes the folder it starts in for a workspace too, so that is the one its sessions work in.
    const child = spawn(server.command, [...server.args, ...homeArgs(this.home, this.toolset)], { cwd: this.cwd(), env, stdio: 'pipe', windowsHide: true });
    const connection = new Connection(child, (method, params) => this.receive(method, params));
    const exit = (error: Error) => this.onExit(child, connection, error);
    child.once('error', (error) => exit(new AgentError(`Antigravity's ACP server failed to start: ${error.message}`)));
    child.once('exit', (code) => exit(new AgentError(`Antigravity's ACP server stopped (exit code ${code}).`)));
    child.stderr?.setEncoding('utf8').on('data', (text: string) => this.onStderr(text));
    let initialized: acp.InitializeResponse;
    try {
      initialized = await this.initialize(connection, server);
    } catch (error) {
      this.stop(child);
      throw error;
    }
    this.log.info(`Antigravity ACP server ${server.version} is ready with its ${this.toolset} tools (${((Date.now() - started) / 1000).toFixed(1)} s)`);
    if (child.pid !== undefined) trackServer(this.pidDir, child.pid, server.command, server.version);
    return { child, connection, server, authMethods: initialized.authMethods ?? [] };
  }

  // ACP leaves it to the client to go when the server answers with a protocol version it doesn't speak.
  private async initialize(connection: Connection, server: Server): Promise<acp.InitializeResponse> {
    const clientInfo = { name: 'antigravity-acp-for-copilot', title: 'Antigravity Models', version: this.version };
    const noLocalAccess = { fs: { readTextFile: false, writeTextFile: false }, terminal: false };
    const answer = connection.request<acp.InitializeResponse>('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: noLocalAccess, clientInfo });
    const initialized = await within(answer, START_MS, `Antigravity's ACP server ${server.version} didn't answer within ${START_MS / 1000} s.`);
    if (initialized.protocolVersion !== PROTOCOL_VERSION) {
      throw new AgentError(`Antigravity's ACP server ${server.version} speaks ACP version ${initialized.protocolVersion}; this extension speaks version ${PROTOCOL_VERSION}.`);
    }
    return initialized;
  }

  private async install(): Promise<Server> {
    const title = "Downloading Google's Antigravity ACP server";
    return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, async (progress) => {
      let reported = 0;
      return this.fetchServer((fraction) => {
        const percent = Math.floor(fraction * 100);
        if (percent > reported) progress.report({ increment: percent - reported, message: `${percent}%` });
        reported = Math.max(reported, percent);
      });
    });
  }

  private async fetchServer(onProgress?: (fraction: number) => void): Promise<Server> {
    return installServer(this.runtimeDir, await checkedRelease(this.version), onProgress);
  }

  // What the server sends the client: session updates, and permission requests it waits on.
  private receive(method: string, params: unknown): unknown {
    const handler = this.handlers.get((params as { sessionId?: string } | undefined)?.sessionId ?? '');
    if (method === 'session/update') return this.heard((params as acp.SessionNotification).update, handler);
    if (method === 'session/request_permission') return handler?.permission(params as acp.RequestPermissionRequest) ?? CANCELLED;
    throw new RpcError(METHOD_NOT_FOUND, `Method not found: ${method}`);
  }

  // Every session lists the same skills, among its commands.
  private heard(update: acp.SessionUpdate, handler: SessionHandler | undefined): void {
    if (update.sessionUpdate === 'available_commands_update') {
      this.skills = update.availableCommands.map(({ name, description }) => name.length + description.length + SKILL_PATH_CHARS);
      this.onSkills?.();
    }
    handler?.update(update);
  }

  private onStderr(text: string): void {
    for (const line of text.split(/\r?\n/)) if (line.trim()) this.log.trace(line);
  }

  private onExit(child: ChildProcess, connection: Connection, error: Error): void {
    connection.close(error);
    rmSync(join(this.pidDir, `${child.pid}-${process.pid}`), { force: true });
    if (this.live?.child !== child) return;
    this.log.warn(error.message);
    this.ended(error);
  }

  private ended(error: Error): void {
    this.live = undefined;
    this.running = undefined;
    const handlers = [...this.handlers.values()];
    this.handlers.clear();
    for (const handler of handlers) handler.exited(error);
  }

  // Its sessions' processes go down with it.
  private stop(child: ChildProcess): void {
    if (child.exitCode !== null || child.pid === undefined) return;
    killTree(child.pid);
    rmSync(join(this.pidDir, `${child.pid}-${process.pid}`), { force: true });
  }
}

function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new AgentError(message)), ms)));
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

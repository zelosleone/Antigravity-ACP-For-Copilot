import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { Agent, AgentError } from './agent.js';
import { Bridge } from './bridge.js';
import { charsOf, parseRequest } from './convert.js';
import { toolsetOf, type Toolset } from './home.js';
import { pickChoice, pickMode, toModels, type AgyModel, type Model } from './models.js';
import type { PermissionMode } from './permissions.js';
import { Sessions, type SpareSetup } from './session.js';
import { Store } from './store.js';

// The server's last model list and the context windows it reported, shown until it answers again.
const MODELS_KEY = 'antigravityAcp.models';
const WINDOWS_KEY = 'antigravityAcp.windows';
const LAST_MODE_KEY = 'antigravityAcp.lastMode';
const CHARS_PER_TOKEN = 4;
const GOOGLE_SIGN_IN = 'oauth-personal';
// After VS Code has been in the background this long with no chat mid-turn, the server and its
// sessions stop to free their memory; they start again in the background when the window is focused.
const AWAY_MS = 15 * 60 * 1000;

type Options = vscode.ProvideLanguageModelChatResponseOptions & {
  readonly modelConfiguration?: { readonly reasoningEffort?: string; readonly permissionMode?: string };
  readonly configuration?: { readonly reasoningEffort?: string; readonly permissionMode?: string };
};

export class AntigravityChatProvider implements vscode.LanguageModelChatProvider<AgyModel>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeLanguageModelChatInformation = this.changed.event;
  private readonly agents: Record<Toolset, Agent>;
  private readonly bridge = new Bridge();
  private readonly store: Store;
  private readonly sessions: Sessions;
  private catalog: Model[];
  private models: AgyModel[];
  private refreshing?: Promise<void>;
  private prompting = false;
  // A failed model refresh restarts a signed-out server, which would cut off a sign-in running on it.
  private signingIn = false;
  private awaySince?: number;
  private asleep = false;
  private readonly timer = setInterval(() => this.tidy(), 60_000);

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly log: vscode.LogOutputChannel,
  ) {
    const version = String(context.extension.packageJSON.version);
    const agent = (toolset: Toolset) => new Agent(context.globalStorageUri.fsPath, version, toolset, () => this.workspaceDir(), log);
    // Each starts with the first chat that needs it, so normally only one runs.
    this.agents = { copilot: agent('copilot'), antigravity: agent('antigravity') };
    this.store = new Store(context.globalState);
    this.sessions = new Sessions(this.store, (models) => this.setCatalog(models));
    this.catalog = this.store.get<Model[]>(MODELS_KEY, []);
    this.models = toModels(this.catalog, this.windows);
    this.timer.unref();
  }

  /** Starts the server and makes a session for the first chat, which also reads the current models. */
  start(): void {
    // VS Code only asks for the models once it hears of a change, so without this the saved ones would stay hidden.
    this.changed.fire();
    void this.refresh();
  }

  focusChanged(focused: boolean): void {
    this.awaySince = focused ? undefined : Date.now();
    if (!focused || !this.asleep) return;
    this.asleep = false;
    if (this.catalog.length === 0) return;
    this.log.info('VS Code is back in focus; starting the server again.');
    this.start();
  }

  async provideLanguageModelChatInformation(options: vscode.PrepareLanguageModelChatModelOptions): Promise<AgyModel[]> {
    if (this.models.length > 0 || options.silent) return this.models;
    await this.refresh();
    return this.models;
  }

  async provideLanguageModelChatResponse(
    model: AgyModel,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    options: Options,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    token: vscode.CancellationToken,
  ): Promise<void> {
    const request = parseRequest(messages);
    const config = options.modelConfiguration ?? options.configuration;
    const settings = { choice: pickChoice(model, config?.reasoningEffort), tools: options.tools ?? [], mode: pickMode(config?.permissionMode) };
    // The next chat's session is made for the same mode, so it can start right away.
    if (settings.mode !== this.lastMode) this.store.set(LAST_MODE_KEY, settings.mode);
    const context = {
      ...this.setup(settings.mode),
      system: request.system,
      conversation: conversationId(options),
      log: this.log,
      onWindow: (id: string, size: number) => this.learnWindow(id, size),
    };
    try {
      const session = await this.sessions.open(request, settings, context);
      await session.respond(progress, token);
    } catch (error) {
      if (!token.isCancellationRequested) throw this.explain(error);
    }
  }

  // Copilot calls this for every key and string of every tool schema, so round instead of ceil.
  async provideTokenCount(_model: AgyModel, text: string | vscode.LanguageModelChatRequestMessage): Promise<number> {
    const chars = typeof text === 'string' ? text.length : charsOf(text);
    return Math.max(1, Math.round(chars / CHARS_PER_TOKEN));
  }

  refresh(): Promise<void> {
    this.refreshing ??= this.load().finally(() => (this.refreshing = undefined));
    return this.refreshing;
  }

  /** Google's own sign-in page opens in the browser; the server keeps the tokens, never this extension. */
  async signIn(): Promise<void> {
    const title = 'Antigravity: finish signing in with Google in your browser';
    const agent = this.agents[toolsetOf(this.lastMode)];
    this.signingIn = true;
    const done = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, async (_progress, token) => {
      const cancel = token.onCancellationRequested(() => agent.restart());
      try {
        await agent.authenticate(await agent.signInMethod(GOOGLE_SIGN_IN));
        return true;
      } catch (error) {
        if (token.isCancellationRequested) return false;
        throw error;
      } finally {
        cancel.dispose();
        this.signingIn = false;
      }
    });
    if (!done) return;
    // The other server reads the new sign-in when it starts.
    for (const other of Object.values(this.agents)) if (other !== agent) other.restart();
    await this.refresh();
  }

  async signOut(): Promise<void> {
    await this.agents[toolsetOf(this.lastMode)].logout().catch((error: unknown) => this.log.warn(`Sign-out failed: ${String(error)}`));
    this.restart();
    this.setCatalog([]);
  }

  restart(): void {
    this.sessions.closeAll();
    for (const agent of Object.values(this.agents)) agent.restart();
  }

  // The server only lists its models to someone signed in.
  describe(): string {
    const version = this.agents[toolsetOf(this.lastMode)].serverVersion;
    return [`Antigravity: signed ${this.catalog.length > 0 ? 'in' : 'out'}`, version && `ACP server ${version}`].filter(Boolean).join(' · ');
  }

  dispose(): void {
    clearInterval(this.timer);
    this.sessions.dispose();
    this.bridge.dispose();
    for (const agent of Object.values(this.agents)) agent.dispose();
    this.changed.dispose();
  }

  private get lastMode(): PermissionMode {
    return pickMode(this.store.get(LAST_MODE_KEY, ''));
  }

  private get windows(): Record<string, number> {
    return this.store.get<Record<string, number>>(WINDOWS_KEY, {});
  }

  private setup(mode: PermissionMode): SpareSetup {
    return { agent: this.agents[toolsetOf(mode)], bridge: this.bridge, cwd: this.workspaceDir() };
  }

  // A new session made ahead of time brings the server's current models.
  private async load(): Promise<void> {
    try {
      await this.sessions.prepare(this.setup(this.lastMode), true);
      this.log.info(`${this.describe()}: ${this.models.length} models`);
    } catch (error) {
      if (!(error instanceof AgentError && error.signedOut)) return this.log.warn(`Model refresh failed: ${String(error)}`);
      if (this.signingIn) return;
      // Signing in starts it again.
      this.restart();
      this.setCatalog([]);
      void this.promptSetup();
    }
  }

  private setCatalog(models: Model[]): void {
    if (JSON.stringify(models) === JSON.stringify(this.catalog)) return;
    this.catalog = models;
    this.store.set(MODELS_KEY, models);
    this.render();
  }

  private learnWindow(model: string, size: number): void {
    if (this.windows[model] === size) return;
    this.store.set(WINDOWS_KEY, { ...this.windows, [model]: size });
    this.render();
  }

  // Unchanged catalogs keep the same objects, so open picker menus stay put.
  private render(): void {
    const models = toModels(this.catalog, this.windows);
    if (JSON.stringify(models) === JSON.stringify(this.models)) return;
    this.models = models;
    this.changed.fire();
  }

  // Frees memory nobody uses: a server without sessions, and everything while VS Code is in the background.
  private tidy(): void {
    const agents = Object.values(this.agents);
    for (const agent of agents) if (agent.unused) agent.restart();
    const away = this.awaySince !== undefined && Date.now() - this.awaySince > AWAY_MS;
    if (!away || this.signingIn || !agents.some((agent) => agent.started) || this.sessions.running()) return;
    this.log.info('VS Code has been in the background for a while; stopping the server until it is back in focus.');
    this.asleep = true;
    this.restart();
  }

  private explain(error: unknown): Error {
    if (!(error instanceof AgentError && error.signedOut)) return error instanceof Error ? error : new Error(String(error));
    void this.promptSetup();
    return new Error('Antigravity is not signed in. Run "Antigravity: Sign In", then try again.');
  }

  private async promptSetup(): Promise<void> {
    if (this.prompting) return;
    this.prompting = true;
    const choice = await vscode.window.showInformationMessage('Sign in with Google to use your Antigravity models in Copilot Chat.', 'Sign In');
    this.prompting = false;
    if (choice) await this.signIn();
  }

  // Remote folders don't exist on this machine, where the server runs.
  private workspaceDir(): string {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
    return folder?.scheme === 'file' && existsSync(folder.fsPath) ? folder.fsPath : this.scratchDir();
  }

  private scratchDir(): string {
    const dir = join(this.context.globalStorageUri.fsPath, 'scratch');
    mkdirSync(dir, { recursive: true });
    return dir;
  }
}

// Copilot passes its conversation id in modelOptions; it keeps two chats from sharing a session.
function conversationId(options: Options): string | undefined {
  const id: unknown = options.modelOptions?._conversationId;
  return typeof id === 'string' ? id : undefined;
}

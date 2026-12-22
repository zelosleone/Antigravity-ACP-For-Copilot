import type * as acp from '@agentclientprotocol/sdk';
import type * as vscode from 'vscode';
import { PERMISSION_MODES, type PermissionMode } from './permissions.js';

// Copilot's prompt budget before the server has reported any context window (it does when a chat starts);
// then each model uses its own.
const UNREPORTED_WINDOW = 1_048_576;

export type SessionOptions = acp.SessionConfigOption[] | null | undefined;

interface Value {
  id: string;
  name: string;
}

/** One of the server's models, with the thinking efforts it offers and the one it starts with. */
export interface Model extends Value {
  efforts: Value[];
  effort: string;
}

/** What a session runs on, by the server's own ids; '' leaves it to the server. */
export interface Choice {
  model: string;
  effort: string;
}

type Option = { enum: string[]; default: string } & Record<string, unknown>;

interface ConfigSchema {
  properties: { reasoningEffort?: Option; permissionMode: Option };
}

export type AgyModel = vscode.LanguageModelChatInformation & {
  readonly isBYOK: true;
  readonly configurationSchema: ConfigSchema;
  /** The server's own id for the model. */
  readonly model: string;
};

/** What a session offers in one of ACP's categories (its models, their thinking efforts), and its current pick. */
export function optionOf(options: SessionOptions, category: 'model' | 'thought_level'): { configId: string; values: Value[]; current: string } | undefined {
  const option = options?.find((candidate) => candidate.category === category && candidate.type === 'select');
  if (option?.type !== 'select') return undefined;
  const entries = option.options.flatMap((entry) => ('group' in entry ? entry.options : [entry]));
  return { configId: option.id, values: entries.map((entry) => ({ id: entry.value, name: entry.name })), current: option.currentValue };
}

/** The model a session is on, with its efforts. A server without a model picker still answers, with its own default model. */
export function currentModel(options: SessionOptions): Model {
  const models = optionOf(options, 'model');
  const efforts = optionOf(options, 'thought_level') ?? { values: [], current: '' };
  const picked = models?.values.find((value) => value.id === models.current) ?? { id: '', name: 'Antigravity' };
  return { ...picked, efforts: efforts.values, effort: efforts.current };
}

/**
 * Copilot gets the server's models, each with its efforts as Copilot's thinking effort option. Nothing
 * about them is fixed here: names, ids, efforts and context windows all come from the server.
 */
export function toModels(models: readonly Model[], windows: Readonly<Record<string, number>>): AgyModel[] {
  return models.map((model) => toModel(model, windowOf(model.id, windows)));
}

/** The server's model and the picked effort, or the model's default effort. */
export function pickChoice({ model, configurationSchema }: AgyModel, configured: string | undefined): Choice {
  const effort = configurationSchema.properties.reasoningEffort;
  return { model, effort: effort?.enum.find((id) => id === configured) ?? effort?.default ?? '' };
}

export function pickMode(configured: string | undefined): PermissionMode {
  return PERMISSION_MODES.find((mode) => mode.id === configured)?.id ?? 'copilot';
}

// The window the server last reported for the model, else for any model.
function windowOf(model: string, windows: Readonly<Record<string, number>>): number {
  return windows[model] || Math.max(0, ...Object.values(windows)) || UNREPORTED_WINDOW;
}

// The server reports one context window and no separate output limit. Copilot budgets prompts with
// maxInputTokens and VS Code shows input plus output as the context size, so the window is all input.
function toModel({ id: model, name, efforts, effort }: Model, window: number): AgyModel {
  const id = name.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-|-$/g, '');
  return {
    id,
    name,
    // A gemini-* family gets Copilot's Gemini-tuned prompts.
    family: id,
    version: id,
    detail: 'Antigravity',
    tooltip: `${name} through Google Antigravity`,
    maxInputTokens: window,
    maxOutputTokens: 0,
    capabilities: { toolCalling: true, imageInput: true },
    isBYOK: true,
    configurationSchema: { properties: { ...(efforts.length > 1 ? { reasoningEffort: effortOption(efforts, effort) } : {}), permissionMode: modeOption() } },
    model,
  };
}

// Copilot's picker shows one option per group next to the model: effort in 'navigation', and
// permissions in 'tokens', the only other group it shows (normally a context-size choice).
function effortOption(efforts: Value[], current: string): Option {
  return {
    type: 'string',
    title: 'Thinking Effort',
    enum: efforts.map((effort) => effort.id),
    enumItemLabels: efforts.map((effort) => effort.name),
    default: current,
    group: 'navigation',
  };
}

function modeOption(): Option {
  return {
    type: 'string',
    title: 'Permissions',
    enum: PERMISSION_MODES.map((mode) => mode.id),
    enumItemLabels: PERMISSION_MODES.map((mode) => mode.label),
    enumDescriptions: PERMISSION_MODES.map((mode) => mode.description),
    default: 'copilot',
    group: 'tokens',
  };
}

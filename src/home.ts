import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { PermissionMode } from './permissions.js';

/**
 * Which of Antigravity's built-in tools a session has. Antigravity fixes that when a session is created,
 * by the agent its server process was started with, so each set runs in a process of its own.
 */
export type Toolset = 'copilot' | 'antigravity';

const DATA = 'antigravity-cli';
const AGENT = 'copilot-tools';
// Only what Copilot has no tool for: web search, and reading the files that hold the whole of a long text. A tool it doesn't know here would end every reply empty.
const AGENT_FILE = `---
name: ${AGENT}
description: Works through the editor's own tools.
mainAgent: true
subagent: false
inheritMcp: true
tools:
  - read_file
  - search_web
---

You are the model behind the chat of the user's code editor. The editor's own tools do the work: use them to read, search and change files and to run commands.
`;
// Texts too long for the server to pass on. In its own folders the server lets the model read nothing but the session's data.
const TEXTS = 'texts';
// Antigravity changes files in the workspace without asking unless told to ask. Asked, the permission mode decides.
const EDITS = 'write_file(*)';
const SESSION_DATA_DAYS = 7;

interface Settings {
  permissions?: { ask?: string[] };
}

export function toolsetOf(mode: PermissionMode): Toolset {
  return mode === 'copilot' ? 'copilot' : 'antigravity';
}

/** What points the server at its home and picks its tools, on top of its own arguments. */
export function homeArgs(home: string, toolset: Toolset): string[] {
  return [`--gemini-dir=${home}`, ...(toolset === 'copilot' ? [`--agent=${AGENT}`] : [])];
}

/** Sets up the server's home before it starts, and drops saved sessions nobody has touched for a week. */
export function prepareHome(home: string): void {
  write(join(home, 'config', 'agents', `${AGENT}.md`), AGENT_FILE);
  const file = join(home, DATA, 'settings.json');
  const settings = readSettings(file);
  const ask = settings.permissions?.ask ?? [];
  if (!ask.includes(EDITS)) write(file, JSON.stringify({ ...settings, permissions: { ...settings.permissions, ask: [...ask, EDITS] } }, null, 2));
  prune(home);
}

/** Keeps a text for the model to read, and returns its file. */
export function saveText(home: string, text: string): string {
  const file = join(home, TEXTS, `${randomUUID()}.txt`);
  write(file, text);
  return file;
}

// The server keeps every session so a chat can resume it. Other windows share this home, hence going by
// age. antigravity-acp is where Google's earlier server, up to 1.5.2, kept its own.
function prune(home: string): void {
  const cutoff = Date.now() - SESSION_DATA_DAYS * 24 * 60 * 60 * 1000;
  const folders = [...['brain', 'conversations', 'log', 'implicit', 'annotations'].map((name) => join(home, DATA, name)), join(home, TEXTS)];
  for (const path of [join(home, 'antigravity-acp'), ...folders.flatMap(children)]) {
    try {
      if (statSync(path).mtimeMs < cutoff) rmSync(path, { recursive: true, force: true });
    } catch {
      // gone, or in use
    }
  }
}

function children(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).map((name) => join(dir, name)) : [];
}

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function readSettings(file: string): Settings {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Settings;
  } catch {
    return {};
  }
}

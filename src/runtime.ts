import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, createReadStream, createWriteStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import bundled from './server.json' with { type: 'json' };

// Google publishes its ACP server (the Antigravity CLI, run as "antigravity acp") through the ACP
// registry, the same source Zed and JetBrains install from. Its releases change without notice, and one
// has already replaced the server with a different program, so none reaches users unchecked: the daily
// check (.github/workflows/upstream.yml) runs this extension on the registry's newest release on every
// platform and commits it as server.json once all of them pass. The extension is built with that file
// and looks it up again for releases that passed later.
const CHECKED = 'https://raw.githubusercontent.com/zelosleone/Antigravity-ACP-For-Copilot/main/src/server.json';
const DOWNLOADS = ['https://storage.googleapis.com/antigravity-public/', 'https://dl.google.com/'];
const PLATFORMS: Record<string, string> = {
  'win32-x64': 'windows-x86_64',
  'win32-arm64': 'windows-aarch64',
  'darwin-arm64': 'darwin-aarch64',
  'darwin-x64': 'darwin-x86_64',
  'linux-x64': 'linux-x86_64',
  'linux-arm64': 'linux-aarch64',
};
// The registry's archive formats; anything else is the bare executable, as Google publishes for Windows.
const ARCHIVE = /\.(zip|tar\.gz|tgz|tar\.bz2|tbz2)$/;
const MARKER = 'server.json';
// Written when a version fails to start: it is tried last from then on, until this extension updates.
const FAILED = 'failed.json';
const LOOKUP_MS = 15_000;
const STALL_MS = 60_000;
// The window that installs touches its lock every few seconds, so one left by a closed window shows.
const LOCK = 'installing';
const LOCK_BEAT_MS = 5000;
const LOCK_STALE_MS = 30_000;
const run = promisify(execFile);

export interface Server {
  version: string;
  command: string;
  args: string[];
}

interface Target {
  archive: string;
  cmd: string;
  args?: string[];
  sha256?: string;
}

export interface Release {
  version: string;
  /** The version of this extension that passed the checks with it. */
  extension: string;
  distribution: { binary: Record<string, Target | undefined> };
}

/** The newest release that has passed the checks with this extension version or an earlier one. */
export async function checkedRelease(extensionVersion: string): Promise<Release> {
  try {
    const response = await fetch(CHECKED, { signal: AbortSignal.timeout(LOOKUP_MS) });
    const published = (await response.json()) as Release;
    const usable = compareVersions(published.extension, extensionVersion) <= 0 && compareVersions(published.version, bundled.version) > 0;
    return usable ? published : bundled;
  } catch {
    return bundled;
  }
}

/**
 * The installed servers, newest first, except that one which failed to start under this extension
 * version goes last: a broken release falls back to the one before it. Releases older than the one
 * this extension was built and checked with don't count.
 */
export function installedServers(root: string, extensionVersion: string): Server[] {
  const servers = (existsSync(root) ? readdirSync(root) : []).map((name) => readJson<Server>(join(root, name, MARKER))).filter((server) => server !== undefined);
  const failed = (server: Server) => Number(readJson<{ extension?: string }>(join(root, server.version, FAILED))?.extension === extensionVersion);
  return servers.filter((server) => compareVersions(server.version, bundled.version) >= 0).sort((a, b) => failed(a) - failed(b) || compareVersions(b.version, a.version));
}

/** Remembers that a version didn't start, so the next start tries the others first. */
export function markFailed(root: string, version: string, extensionVersion: string): void {
  writeFileSync(join(root, version, FAILED), JSON.stringify({ extension: extensionVersion }));
}

/** A version that started stays; older ones it replaces go, unless another window still runs them. */
export function keepWorking(root: string, version: string, inUse: readonly string[]): void {
  rmSync(join(root, version, FAILED), { force: true });
  for (const name of readdirSync(root)) {
    if (compareVersions(name, version) >= 0 || inUse.includes(name)) continue;
    try {
      rmSync(join(root, name), { recursive: true, force: true });
    } catch {
      // in use
    }
  }
}

/**
 * Downloads a release for this platform unless it is already here. Windows that start together share one
 * download: the first makes it, the others wait. Older versions stay until this one has started (see
 * keepWorking).
 */
export async function installServer(root: string, release: Release, onProgress?: (fraction: number) => void): Promise<Server> {
  const target = targetOf(release);
  const dir = join(root, release.version);
  const marker = join(dir, MARKER);
  mkdirSync(dir, { recursive: true });
  return locked(join(dir, LOCK), async () => {
    const installed = readJson<Server>(marker);
    if (installed) return installed;
    const server: Server = { version: release.version, command: join(dir, target.cmd), args: target.args ?? [] };
    await fetchServer(target, server.command, dir, onProgress);
    writeFileSync(marker, JSON.stringify(server));
    return server;
  });
}

function targetOf(release: Release): Target {
  const target = release.distribution.binary[PLATFORMS[`${process.platform}-${process.arch}`] ?? ''];
  if (!target) throw new Error(`Google publishes no Antigravity ACP server for ${process.platform}-${process.arch}.`);
  if (!DOWNLOADS.some((prefix) => target.archive.startsWith(prefix))) throw new Error(`Refusing to download from ${target.archive}.`);
  return target;
}

async function fetchServer(target: Target, command: string, dir: string, onProgress?: (fraction: number) => void): Promise<void> {
  const file = ARCHIVE.test(target.archive) ? join(dir, 'download') : command;
  await download(target.archive, file, onProgress);
  if (target.sha256 && (await checksum(file)) !== target.sha256) throw new Error(`The download of ${target.archive} doesn't match the checksum Google published for it.`);
  if (file !== command) {
    await unpack(target.archive, file, dir);
    rmSync(file, { force: true });
  }
  if (process.platform !== 'win32') chmodSync(command, 0o755);
}

async function locked<T>(lock: string, work: () => Promise<T>): Promise<T> {
  while (!claim(lock)) await sleep(1000);
  const beat = setInterval(() => void utimes(lock, new Date(), new Date()).catch(() => undefined), LOCK_BEAT_MS);
  try {
    return await work();
  } finally {
    clearInterval(beat);
    rmSync(lock, { force: true });
  }
}

function claim(lock: string): boolean {
  try {
    closeSync(openSync(lock, 'wx'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const touched = statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? 0;
    if (Date.now() - touched > LOCK_STALE_MS) rmSync(lock, { force: true });
    return false;
  }
}

// A connection that brings nothing for a minute is given up, so a chat waiting on the server gets an answer.
async function download(url: string, file: string, onProgress?: (fraction: number) => void): Promise<void> {
  const abort = new AbortController();
  const stalled = setTimeout(() => abort.abort(new Error(`Downloading ${url} stopped halfway.`)), STALL_MS);
  try {
    const response = await fetch(url, { signal: abort.signal });
    if (!response.ok || !response.body) throw new Error(`Downloading ${url} failed with HTTP ${response.status}.`);
    const total = Number(response.headers.get('content-length')) || 0;
    let received = 0;
    const body = Readable.fromWeb(response.body as ReadableStream<Uint8Array>);
    body.on('data', (chunk: Buffer) => {
      stalled.refresh();
      received += chunk.length;
      if (total > 0) onProgress?.(received / total);
    });
    await pipeline(body, createWriteStream(file));
  } finally {
    clearTimeout(stalled);
  }
}

async function checksum(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

// Windows and macOS ship bsdtar, which reads zip archives too; Linux has unzip for them.
async function unpack(archive: string, file: string, dir: string): Promise<void> {
  if (process.platform === 'linux' && archive.endsWith('.zip')) await run('unzip', ['-o', '-q', file, '-d', dir]);
  else await run('tar', ['-xf', file, '-C', dir]);
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

// "1.10.0" after "1.9.2"; anything that isn't a number ("rc1") counts as 0.
function compareVersions(a: string, b: string): number {
  const parts = (version: string) => version.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  const left = parts(a);
  const right = parts(b);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

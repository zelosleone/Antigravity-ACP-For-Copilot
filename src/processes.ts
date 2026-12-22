import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const WINDOWS = process.platform === 'win32';

interface Tracked {
  file: string;
  server: number;
  owner: number;
  name: string;
  version?: string;
}

/** Records the server a window started as "<server pid>-<window pid>", with its executable and version. */
export function trackServer(dir: string, pid: number, command: string, version: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${pid}-${process.pid}`), JSON.stringify({ name: WINDOWS ? basename(command) : command, version }));
}

/**
 * Stops servers whose window is gone; the name check keeps a reused pid from being hit. A server goes by
 * itself when its window does, so this only finds one that hangs, or Google's earlier one (up to 1.5.2).
 */
export async function reapOrphans(dir: string): Promise<void> {
  for (const tracked of trackedServers(dir)) {
    if (alive(tracked.owner)) continue;
    if (alive(tracked.server) && (await named(tracked.server, tracked.name))) killTree(tracked.server);
    rmSync(tracked.file, { force: true });
  }
}

/** The server versions open windows are running. */
export function versionsInUse(dir: string): string[] {
  return trackedServers(dir).flatMap((tracked) => (tracked.version && alive(tracked.owner) && alive(tracked.server) ? [tracked.version] : []));
}

/** Stops a process and its children. Synchronous, so it is done before the extension host exits. */
export function killTree(pid: number): void {
  try {
    if (WINDOWS) execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else process.kill(pid);
  } catch {
    // already gone
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// tasklist only knows the executable's name; ps has the whole command line, path included.
async function named(pid: number, name: string): Promise<boolean> {
  const listing = WINDOWS ? run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true }) : run('ps', ['-ww', '-p', String(pid), '-o', 'args=']);
  return listing.then(({ stdout }) => name !== '' && stdout.toLowerCase().includes(name.toLowerCase()), () => false);
}

function trackedServers(dir: string): Tracked[] {
  return (existsSync(dir) ? readdirSync(dir) : []).map((file) => {
    const [server, owner] = file.split('-').map(Number);
    const recorded = readRecord(join(dir, file));
    return { file: join(dir, file), server, owner, name: recorded.name ?? '', version: recorded.version };
  });
}

function readRecord(file: string): { name?: string; version?: string } {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as { name?: string; version?: string };
  } catch {
    return {};
  }
}

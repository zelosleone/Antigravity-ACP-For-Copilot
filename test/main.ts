// The end-to-end tests: the packaged extension, installed in a real VS Code, running Google's real ACP
// server. Only the two ends are stand-ins: the Gemini API behind the server, and Copilot in front of the
// extension. VSCODE names an executable to use instead of downloading the newest stable VS Code. A
// regular expression given as an argument runs only the tests whose names match it.
import { downloadAndUnzipVSCode, resolveCliArgsFromVSCodeExecutablePath, runTests } from '@vscode/test-electron';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { Gemini } from './gemini.js';

const SKILLS = 60;
const START_MS = 180_000;
const root = resolve(import.meta.dirname, '../..');
const { name, publisher } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name: string; publisher: string };
// Short, because VS Code puts a socket in there, and the system limits the length of its path.
const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'agy-')));
const extensions = join(dir, 'e');
// Many users have a space in their name, or a letter that ASCII doesn't, and so do their folders.
const user = join(dir, 'u ş');
const workspace = join(dir, 'w ş');
const storage = join(user, 'User', 'globalStorage', `${publisher}.${name}`.toLowerCase());
const profile = ['--user-data-dir', user, '--extensions-dir', extensions];
const copilot = join(root, 'out', 'test', 'copilot');
const launchArgs = [workspace, ...profile, '--enable-proposed-api=test.copilot-stand-in', `--log=${publisher}.${name}:trace`];
const results = join(dir, 'results.txt');

function write(file: string, content: string | object): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
}

function install(vscode: string): void {
  const windows = process.platform === 'win32';
  const [cli, ...args] = resolveCliArgsFromVSCodeExecutablePath(vscode, { reuseMachineInstall: true });
  const all = [cli, ...args, ...profile, '--no-sandbox', '--install-extension', join(root, 'out', 'test', 'extension.vsix')];
  const [command, ...rest] = windows ? all.map((arg) => `"${arg}"`) : all;
  const { status } = spawnSync(command, rest, { shell: windows, stdio: 'inherit' });
  if (status !== 0) throw new Error('Installing the extension failed.');
}

// Signed in with an API key: the server then calls the Gemini API, whose address a variable sets.
function signIn(): void {
  write(join(storage, 'home', 'antigravity-cli', 'cache', 'acp-auth-state.json'), { methodId: 'gemini-api-key' });
}

// Skills share the model's room for definitions with Copilot's tools, so there are many of them.
function fillWorkspace(): void {
  write(join(workspace, 'notes.txt'), 'The secret word is marmalade.\n');
  for (let i = 0; i < SKILLS; i++) {
    write(join(workspace, '.agents', 'skills', `skill-${i}`, 'SKILL.md'), `---\nname: skill-${i}\ndescription: ${`Skill ${i} helps with something. `.repeat(10)}\n---\n\nDo it.\n`);
  }
}

function variables(part: string, gemini: string): Record<string, string> {
  return { AGY_PART: part, AGY_DIR: dir, AGY_STORAGE: storage, AGY_RESULTS: results, AGY_ONLY: process.argv[2] ?? '', GEMINI_API_KEY: 'none', GOOGLE_GEMINI_BASE_URL: gemini };
}

async function run(vscode: string, part: string, gemini: string): Promise<void> {
  writeFileSync(results, `\n${part}\n`);
  // VS Code has a lot to say itself.
  const output = new Writable({
    write(chunk: Buffer, _encoding, done) {
      appendFileSync(join(dir, `${part}.log`), chunk);
      done();
    },
  });
  const done = runTests({
    vscodeExecutablePath: vscode,
    reuseMachineInstall: true,
    extensionDevelopmentPath: copilot,
    extensionTestsPath: join(copilot, 'suite.js'),
    extensionTestsEnv: variables(part, gemini),
    stdout: output,
    stderr: output,
    launchArgs,
  });
  await done.finally(() => console.log(readFileSync(results, 'utf8')));
}

// VS Code keeps nothing for its next start while it runs tests. Here it starts as it does for users; the
// stand-in runs the tests by itself and closes it.
async function start(vscode: string, part: string, gemini: string): Promise<void> {
  writeFileSync(results, `\n${part}\n`);
  const args = [...launchArgs, '--extensionDevelopmentPath', copilot, '--no-sandbox', '--disable-updates', '--disable-workspace-trust', '--skip-welcome'];
  await once(spawn(vscode, args, { env: { ...process.env, ...variables(part, gemini), AGY_ALONE: '1' }, stdio: 'ignore', timeout: START_MS }), 'exit');
  const text = readFileSync(results, 'utf8');
  console.log(text);
  if (!text.endsWith('Done.\n')) throw new Error(`Not all of ${part} passed.`);
}

// Every server has to go when its window does.
async function checkLeftovers(): Promise<void> {
  for (let tries = 20; leftovers().length > 0; tries--) {
    if (tries === 0) throw new Error(`The server outlived VS Code:\n${leftovers().join('\n')}`);
    await sleep(500);
  }
}

function leftovers(): string[] {
  if (process.platform !== 'win32') return linesOf('ps', '-axww', '-o', 'pid=,args=').filter((line) => line.includes(dir) && line.includes('runtime'));
  // tasklist only knows the executables' names.
  const names = readdirSync(join(storage, 'runtime'), { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.exe')).map((file) => basename(file));
  return linesOf('tasklist', '/FO', 'CSV', '/NH').filter((line) => names.some((name) => line.includes(name)));
}

function linesOf(command: string, ...args: string[]): string[] {
  return execFileSync(command, args).toString().split('\n');
}

function printLogs(): void {
  const logs = readdirSync(join(user, 'logs'), { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('Antigravity Models.log'));
  for (const file of logs) console.log(`\n${file}\n${readFileSync(join(user, 'logs', file), 'utf8')}`);
}

const gemini = new Gemini(join(dir, 'gemini.log'));
try {
  const address = await gemini.start();
  const vscode = process.env.VSCODE ?? (await downloadAndUnzipVSCode());
  write(join(user, 'User', 'settings.json'), { 'telemetry.telemetryLevel': 'off', 'extensions.autoUpdate': false, 'workbench.startupEditor': 'none' });
  fillWorkspace();
  install(vscode);
  await run(vscode, 'signedOut', address);
  signIn();
  await run(vscode, 'chats', address);
  await start(vscode, 'beforeRestart', address);
  await start(vscode, 'afterRestart', address);
  await checkLeftovers();
  console.log('\nAll tests passed.');
} catch (error) {
  printLogs();
  console.log(`\n${String(error)}`);
  process.exitCode = 1;
} finally {
  gemini.stop();
  if (process.env.KEEP) console.log(`Kept ${dir}`);
  else rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 1000 });
}

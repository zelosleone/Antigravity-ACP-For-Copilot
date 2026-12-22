import type { InitializeResponse } from '@agentclientprotocol/sdk';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import * as vscode from 'vscode';
import { homeArgs } from '../../src/home.js';
import { killTree } from '../../src/processes.js';
import { Connection, RpcError } from '../../src/rpc.js';
import type { Server } from '../../src/runtime.js';
import { Store } from '../../src/store.js';
import { definitions, SAVED_FILE, script, stringsIn, textOf, type GeminiRequest, type Step } from '../gemini.js';
import { Chat, copilotTools, heard, image, tool, user, type Settings, type Tool } from './chat.js';

const { AGY_PART = '', AGY_DIR = '', AGY_STORAGE = '', AGY_RESULTS = '', AGY_ONLY = '', AGY_ALONE } = process.env;
const VENDOR = 'antigravity-acp';
// The first start downloads the server.
const START_MS = 180_000;
const TEST_MS = 60_000;
const REPLAY = '<conversation_history>';
// How VS Code's "Local" chats and its "Copilot" ones ask for a summary to go on from.
const COMPACT = 'The conversation has grown too large for the context window and must be compacted now. Output your summary wrapped in <summary> and </summary> tags. ';
const COMPACT_COPILOT = 'Please create a detailed summary of the conversation so far. The history is being compacted so moving forward, all conversation history will be removed. ';
const DOT = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const workspace = vscode.workspace.workspaceFolders?.[0].uri.fsPath ?? '';
let memento: vscode.Memento;
let models: vscode.LanguageModelChat[] = [];
let announced = false;

const parts: Record<string, Record<string, () => Promise<void>>> = {
  signedOut: {
    'the server offers signing in with Google, and asks for it': async () => {
      const { command, args } = installed() as Server;
      const child = spawn(command, [...args, ...homeArgs(join(AGY_DIR, 'other-home'), 'antigravity')], { cwd: workspace, stdio: 'pipe', windowsHide: true });
      const connection = new Connection(child, () => undefined);
      try {
        const { protocolVersion, authMethods } = await connection.request<InitializeResponse>('initialize', { protocolVersion: 1, clientCapabilities: {} });
        assert.equal(protocolVersion, 1);
        assert.ok(authMethods?.some(({ id }) => id === 'oauth-personal'), JSON.stringify(authMethods));
        await assert.rejects(connection.request('session/new', { cwd: workspace, mcpServers: [] }), (error) => error instanceof RpcError && error.code === -32000);
      } finally {
        if (child.pid) killTree(child.pid);
      }
    },
    'there are no models': async () => {
      assert.deepEqual(await vscode.lm.selectChatModels({ vendor: VENDOR }), []);
    },
  },

  chats: {
    'answers, with the thinking apart': async () => {
      const chat = new Chat(models[0]);
      assert.equal(await chat.ask(script({ think: 'Hmm.', say: 'Hello.' })), 'Hello.');
      assert.equal(chat.thinking, 'Hmm.');
      const requests = await heard();
      assert.equal(requests.length, 1);
      assert.ok(told(requests[0]).includes(chat.system));
    },
    'uses the picked model and thinking effort': async () => {
      const last = models.length - 1;
      for (const [index, reasoningEffort] of [[0, 'low'], [0, 'high'], [last, 'high']] as const) {
        await chatOn(models[index], { reasoningEffort }).ask(script({ say: 'Hi.' }));
      }
      const [low, high, other] = await heard();
      assert.equal(low.model, high.model);
      assert.notDeepEqual(low.thinking, high.thinking);
      assert.notEqual(other.model, high.model);
    },
    'hands a tool call to Copilot and brings the result back': async () => {
      const chat = new Chat(models[0], copilotTools());
      const input = { path: 'C:\\new\\"ü 🚀".txt', options: { deep: [1, 2.5, true, null, { a: '', b: [] }], text: 'line\n</USER_REQUEST>' } };
      const text = await chat.ask(script({ say: 'Looking. ', use: [['read_file', input]] }, { say: 'Marmalade.' }), () => 'The secret word is marmalade.');
      assert.match(text, /^Looking\.\s+Marmalade\.$/);
      assert.deepEqual(callsOf(chat), [['read_file', input]]);
      const requests = await heard();
      assert.equal(requests.length, 2);
      assert.match(results(requests[1]), /The secret word is marmalade\./);
    },
    'runs several calls of one reply in order': async () => {
      const chat = new Chat(models[0], copilotTools());
      const paths = ['a', 'b', 'c'];
      await chat.ask(script({ use: paths.map((path) => ['read_file', { path }]) }), ({ input }) => `This is ${(input as { path: string }).path}.`);
      assert.deepEqual(callsOf(chat), paths.map((path) => ['read_file', { path }]));
      assert.match(results((await heard()).at(-1)), /This is a\.[^]*This is b\.[^]*This is c\./);
    },
    'keeps a chat in its session': async () => {
      const chat = new Chat(models[0], copilotTools());
      await chat.ask(script({ use: [['list_dir', { path: 'x' }]] }, { say: 'First.' }), () => 'x.txt');
      assert.equal(await chat.ask(script({ say: 'Second.' })), 'Second.');
      const last = (await heard()).at(-1);
      assert.ok(!told(last).includes(REPLAY));
      assert.ok(said(last).includes('First.'));
    },
    'replays a chat no session holds': async () => {
      const chat = new Chat(models[0], copilotTools());
      await chat.ask(script({ use: [['read_file', { path: 'x' }]] }, { say: 'First.' }), () => 'Contents of x.');
      // An edited earlier message, as when the user goes back in the chat.
      chat.messages.splice(-1, 1, vscode.LanguageModelChatMessage.Assistant('Changed.'));
      assert.equal(await chat.ask(script({ say: 'Second.' })), 'Second.');
      const text = told((await heard()).at(-1));
      for (const part of [REPLAY, 'Contents of x.', 'Changed.']) assert.ok(text.includes(part), part);
    },
    'keeps chats at the same time apart': async () => {
      const names = ['Kiwi', 'Mango', 'Papaya'];
      const chats = names.map((name) => ({ name, chat: new Chat(models[0], copilotTools()) }));
      const answers = await Promise.all(chats.map(({ name, chat }) => chat.ask(script({ wait: 300, use: [['read_file', { path: name }]] }, { wait: 300, say: name }), () => `Contents of ${name}.`)));
      assert.deepEqual(answers, names);
      for (const { name, chat } of chats) assert.deepEqual(callsOf(chat), [['read_file', { path: name }]]);
      for (const { contents } of await heard()) assert.equal(names.filter((name) => JSON.stringify(contents).includes(name)).length, 1);
    },
    'passes images on': async () => {
      const chat = new Chat(models[0], copilotTools());
      await chat.ask([image(DOT), new vscode.LanguageModelTextPart(script({ use: [['fetch_webpage', { path: 'x' }]] }, { say: 'Two dots.' }))], () => ({ text: 'A dot.', image: DOT }));
      const parts = (await heard()).at(-1)?.contents.flatMap((content) => content.parts.flatMap((part) => [part, ...(part.functionResponse?.parts ?? [])])) ?? [];
      assert.deepEqual(parts.flatMap((part) => part.inlineData?.data ?? []), [DOT, DOT].map((dot) => dot.toString('base64')));
    },
    'takes messages of any length': async () => {
      const text = `${lines(10_000)}\n${script({ call: [['read_file', { Path: SAVED_FILE, StartLine: 5000, EndLine: 5001 }]] }, { say: 'Read it.' })}`;
      assert.equal(await new Chat(models[0], copilotTools()).ask(text), 'Read it.');
      const [first, second] = await heard();
      assert.match(told(first), /ş line 0 [^]*ş line 9999 /);
      assert.doesNotMatch(told(first), /ş line 5000 /);
      assert.match(results(second), /ş line 5000 /);
    },
    'takes tool results of any length': async () => {
      const chat = new Chat(models[0], [...copilotTools(), ...Array.from({ length: 50 }, (_, i) => tool(`mcp_server_tool${i}`, 1200))]);
      for (const name of ['read_file', 'mcp_server_tool49']) {
        await chat.ask(script({ use: [[name, { path: 'x' }]] }, { call: [['read_file', { Path: SAVED_FILE, StartLine: 1500, EndLine: 1501 }]] }, { say: 'Read it.' }), () => lines(3000));
        const [, first, second] = await heard();
        assert.match(results(first), /ş line 0 [^]*ş line 2999 /);
        assert.doesNotMatch(results(first), /ş line 1500 /);
        assert.match(results(second), /ş line 1500 /);
      }
    },
    'stops when the user does': async () => {
      const chat = new Chat(models[0], copilotTools());
      const stop = new vscode.CancellationTokenSource();
      setTimeout(() => stop.cancel(), 500);
      const started = Date.now();
      await chat.ask(script({ wait: 20_000, say: 'Too late.' }), undefined, stop.token).catch(() => undefined);
      assert.ok(Date.now() - started < 5000);
      chat.messages = [];
      assert.equal(await chat.ask(script({ say: 'Still here.' })), 'Still here.');
    },
    'shows what the API refuses': async () => {
      assert.match(await new Chat(models[0]).ask(script({ fail: 400 })), /Refused with 400/);
    },

    // Which tools the model has.
    'offers every tool, however many there are': async () => {
      const others = Array.from({ length: 100 }, (_, i) => tool(`mcp_server_tool${i}`, 1200));
      const chat = new Chat(models[0], [...others, ...copilotTools()]);
      const use = ['run_in_terminal', 'copilot_tool_23', 'mcp_server_tool0', 'mcp_server_tool99'].map((name): [string, object] => [name, { path: name, options: { n: 1 } }]);
      await chat.ask(script({ use }));
      assert.deepEqual(callsOf(chat), use);
      const [request] = await heard();
      const defined = definitions(request.contents).map(({ name }) => `mcp_vscode_${name}`);
      assert.deepEqual([...namesOf(request).filter((name) => name.startsWith('mcp_vscode_')), ...defined].sort(), chat.tools.map(({ name }) => `mcp_vscode_${name}`).sort());
    },
    'offers tools whatever their names': async () => {
      const names = ['mcp_a_server_with_a_long_name_and_a_tool_with_an_even_longer_name', 'dots.and/slashes', 'türkçe_araç'];
      const chat = new Chat(models[0], [...copilotTools(), ...names.map((name) => tool(name))]);
      await chat.ask(script({ use: names.map((name) => [name, { path: name }]) }));
      assert.deepEqual(callsOf(chat), names.map((name) => [name, { path: name }]));
    },
    'has tools that come up in the middle of a turn': async () => {
      const chat = new Chat(models[0], [tool('read_file'), tool('activate_browser_tools')]);
      const run = ({ name }: { name: string }) => (name === 'activate_browser_tools' ? { text: 'They are on.', tools: [tool('open_page'), tool('click')] } : `${name} ran.`);
      const text = await chat.ask(script({ use: [['activate_browser_tools', { path: '' }]] }, { use: [['open_page', { path: 'a' }]] }, { use: [['click', { path: 'b' }]] }, { say: 'Clicked.' }), run);
      assert.equal(text, 'Clicked.');
      assert.deepEqual(callsOf(chat).map(([name]) => name), ['activate_browser_tools', 'open_page', 'click']);
      // From the next turn on they are tools like all others.
      await heard();
      await chat.ask(script({ use: [['click', { path: 'c' }]] }));
      assert.ok(namesOf((await heard())[0]).includes('mcp_vscode_click'));
    },
    'drops tools the user turns off': async () => {
      const chat = new Chat(models[0], copilotTools());
      await chat.ask(script({ say: 'First.' }));
      chat.tools = chat.tools.filter(({ name }) => name !== 'fetch_webpage');
      await chat.ask(script({ say: 'Second.' }));
      const [before, after] = await heard();
      assert.ok(namesOf(before).includes('mcp_vscode_fetch_webpage'));
      assert.ok(!namesOf(after).includes('mcp_vscode_fetch_webpage'));
      assert.ok(!told(after).includes(REPLAY));
    },
    'answers a call to a tool that does not exist': async () => {
      const chat = new Chat(models[0], [...copilotTools(), tool('activate_x')]);
      await chat.ask(script({ call: [['call_mcp_tool', { ServerName: 'vscode', ToolName: 'nonsense', Arguments: {} }]] }, { say: 'I see.' }));
      assert.deepEqual(callsOf(chat), []);
      assert.match(results((await heard()).at(-1)), /no tool named nonsense/);
    },

    // The permission modes.
    'Copilot Tools: has no edit or command tools of its own': async () => {
      await new Chat(models[0], copilotTools()).ask(script({ say: 'Hi.' }));
      await chatOn(models[0], { permissionMode: 'yolo' }).ask(script({ say: 'Hi.' }));
      const [copilot, yolo] = (await heard()).map((request) => namesOf(request).filter((name) => !name.startsWith('mcp_vscode_')));
      note(`Copilot Tools: ${copilot.join(' ')}`);
      note(`YOLO: ${yolo.join(' ')}`);
      const powerful = ['write_file', 'edit_file', 'run_command'];
      assert.deepEqual(powerful.filter((name) => yolo.includes(name)), powerful);
      assert.deepEqual(copilot.filter((name) => powerful.includes(name)), []);
    },
    'Copilot Tools: runs none of its own even when called': async () => assert.deepEqual((await own('copilot')).done, []),
    'Copilot Tools: reads files in the workspace, and asks for others': async () => {
      const chat = new Chat(models[0], copilotTools());
      const read = (file: string) => chat.ask(script({ call: [['read_file', { Path: file }]] }, { say: 'Read it.' }));
      assert.match(await read(join(workspace, 'notes.txt')), /^\s*> Read `notes\.txt`\s+Read it\.$/);
      assert.match(results((await heard()).at(-1)), /marmalade/);
      const { SystemRoot } = process.env;
      assert.match(await read(SystemRoot ? join(SystemRoot, 'win.ini') : '/etc/hosts'), /^\s*> Not allowed to read /);
    },
    'Ask: runs nothing the user has not allowed, and says so': async () => {
      const { done, text } = await own('default');
      assert.deepEqual(done, []);
      assert.match(text, /> Not allowed to edit default-edited\.txt[^]*> Not allowed to run: /);
    },
    'Auto Edit: edits, but does not run commands': async () => assert.deepEqual((await own('auto_edit')).done, ['edited']),
    'YOLO: edits and runs commands': async () => assert.deepEqual((await own('yolo')).done, ['edited', 'ran']),
    'goes on in the same chat after a switch of modes': async () => {
      const chat = new Chat(models[0], copilotTools());
      await chat.ask(script({ use: [['read_file', { path: 'x' }]] }, { say: 'First.' }), () => 'Contents of x.');
      chat.settings = { permissionMode: 'yolo' };
      await chat.ask(script({ use: [['read_file', { path: 'y' }]] }, { say: 'Second.' }), () => 'Contents of y.');
      chat.settings = { permissionMode: 'default' };
      assert.equal(await chat.ask(script({ say: 'Third.' })), 'Third.');
      const last = told((await heard()).at(-1));
      for (const part of ['Contents of x.', 'The user switched to Ask.']) assert.ok(last.includes(part), part);
    },

    // What Copilot does beyond plain chats.
    'has an autopilot turn say something before it ends': async () => {
      const chat = new Chat(models[0], [...copilotTools(), tool('task_complete')]);
      const text = await chat.ask(script({ use: [['task_complete', { path: '' }]] }, { say: 'Here is what I did.', use: [['task_complete', { path: '' }]] }));
      assert.match(text, /Here is what I did\./);
      assert.equal(chat.calls.length, 1);
    },
    'catches up on what the chat gained without it': async () => {
      const { Assistant } = vscode.LanguageModelChatMessage;
      const result = (id: string, text: string) => user([new vscode.LanguageModelToolResultPart(id, [new vscode.LanguageModelTextPart(text)])]);
      const chat = new Chat(models[0], copilotTools());
      // "Copilot" chats read the output of a finished background command by themselves, as if the model had asked for it.
      const finish = (id: string, words: string) =>
        chat.messages.push(user(`<system_notification>${id} has completed.</system_notification> ${words}`), Assistant([new vscode.LanguageModelToolCallPart(id, 'read_bash', { shellId: id })]), result(id, `Output of ${id}.`));
      await chat.ask(script({ say: 'Two commands are running.' }));
      finish('one', script({ say: 'One is done.' }));
      const { text } = await chat.send(chat.messages);
      assert.equal(text, 'One is done.');
      chat.messages.push(Assistant(text), user(script({ use: [['read_file', { path: 'x' }]] }, { say: 'Read.' })));
      const { calls } = await chat.send(chat.messages);
      chat.messages.push(Assistant(calls), result(calls[0].callId, 'Contents of x.'));
      finish('two', '');
      assert.equal((await chat.send(chat.messages)).text, 'Read.');
      // The user may also have asked another model something, even before a restart.
      chat.messages.push(Assistant('Read.'), user('And you?'), Assistant('The other answer.'));
      for (const pid of servers()) killTree(pid);
      await until(() => servers().length === 0, 5000);
      assert.equal(await chat.ask(script({ say: 'I see.' })), 'I see.');
      const requests = await heard();
      for (const request of requests) assert.ok(!told(request).includes(REPLAY));
      const last = requests.at(-1);
      for (const words of ['Output of one.', 'Contents of x.', 'Output of two.', 'The other answer.']) assert.equal(JSON.stringify(last?.contents).split(words).length, 2, words);
      assert.deepEqual(said(last), ['Two commands are running.', 'One is done.', 'Read.']);
    },
    'compacts a chat on the side': async () => {
      const chat = new Chat(models[0], copilotTools());
      chat.messages.push(user(script({ use: [['read_file', { path: 'x' }]] }, { say: 'Read.' })));
      const { calls } = await chat.send(chat.messages);
      const results = user([new vscode.LanguageModelToolResultPart(calls[0].callId, [new vscode.LanguageModelTextPart('Contents of x.')])]);
      chat.messages.push(vscode.LanguageModelChatMessage.Assistant(calls), results);
      const [summary, reply] = await Promise.all([chat.send([...chat.messages, user(COMPACT + script({ say: '<summary>x</summary>' }))]), chat.send(chat.messages)]);
      assert.deepEqual([summary.text, reply.text], ['<summary>x</summary>', 'Read.']);
      const aside = (await heard()).find((request) => told(request).includes(COMPACT));
      assert.ok(told(aside).includes('Contents of x.'));
      assert.ok(!told(aside).includes(REPLAY));
      // From then on the summary stands in for the messages.
      chat.messages = [user('<conversation-summary>They read x.</conversation-summary>')];
      assert.equal(await chat.ask(script({ say: 'Going on.' })), 'Going on.');
      assert.ok(told((await heard()).at(-1)).includes('They read x.'));
    },
    'compacts a chat before a turn': async () => {
      const chat = new Chat(models[0], copilotTools());
      await chat.ask(script({ say: 'First.' }));
      const next = [...chat.messages, user(script({ say: 'Second.' }))];
      const [summary, reply] = await Promise.all([chat.send([...next, user(COMPACT + script({ say: '<summary>x</summary>' }))]), chat.send(next)]);
      assert.deepEqual([summary.text, reply.text], ['<summary>x</summary>', 'Second.']);
      for (const request of await heard()) assert.ok(!told(request).includes(REPLAY));
    },
    'compacts a "Copilot" chat': async () => {
      const chat = new Chat(models[0], copilotTools());
      const compact = async (messages: vscode.LanguageModelChatMessage[]) => {
        assert.equal((await chat.send([...messages, user(COMPACT_COPILOT + script({ say: 'Summary.' }))])).text, 'Summary.');
      };
      // In the middle of a turn, without the call that is running.
      const run = async () => {
        await compact(chat.messages.slice(0, -1));
        return 'Contents.';
      };
      assert.equal(await chat.ask(script({ use: [['read_file', { path: 'x' }]] }, { use: [['read_file', { path: 'y' }]] }, { say: 'Read.' }), run), 'Read.');
      // Or when the user types /compact, maybe long after the chat's session was closed.
      for (const pid of servers()) killTree(pid);
      await until(() => servers().length === 0, 5000);
      await compact(chat.messages);
      for (const request of await heard()) assert.ok(!told(request).includes(REPLAY));
    },
    'runs a subagent in the middle of a turn': async () => {
      const chat = new Chat(models[0], [...copilotTools(), tool('runSubagent')]);
      const run = async ({ name }: { name: string }) => {
        if (name !== 'runSubagent') return 'Contents of x.';
        // It shares the chat's id, but not its instructions.
        const subagent = new Chat(models[0], copilotTools());
        Object.assign(subagent, { id: chat.id, system: 'You are a subagent.' });
        return subagent.ask(script({ use: [['read_file', { path: 'x' }]] }, { say: 'Found it.' }), () => 'Contents of x.');
      };
      assert.equal(await chat.ask(script({ use: [['runSubagent', { path: '' }]] }, { say: 'It found it.' }), run), 'It found it.');
      const requests = await heard();
      assert.match(results(requests.at(-1)), /Found it\./);
      for (const request of requests) assert.ok(!told(request).includes(REPLAY));
    },
    'answers another extension': async () => {
      const response = await models[0].sendRequest([user(script({ say: 'Hello.' }))], {});
      let text = '';
      for await (const part of response.text) text += part;
      assert.equal(text, 'Hello.');
    },
    'goes on in the same session after the server crashed': async () => {
      const chat = new Chat(models[0], copilotTools());
      await chat.ask(script({ say: 'Before.' }));
      for (const pid of servers()) killTree(pid);
      await until(() => servers().length === 0, 5000);
      assert.equal(await chat.ask(script({ use: [['read_file', { path: 'x' }]] }, { say: 'After.' })), 'After.');
      const last = (await heard()).at(-1);
      assert.ok(!told(last).includes(REPLAY));
      assert.ok(said(last).includes('Before.'));
    },
    'keeps what it stores in quick succession': async () => {
      const store = new Store(memento);
      for (let i = 0; i < 40; i++) {
        store.set(`${i}`, i);
        await sleep(i % 4);
        store.set(`${i} again`, i);
        await sleep(25);
      }
      await until(() => memento.keys().length === 80, 5000);
    },
  },

  beforeRestart: {
    'starts a chat that goes on after a restart': async () => {
      assert.equal(await lasting().ask(script({ say: 'Before.' })), 'Before.');
    },
  },

  afterRestart: {
    // VS Code's model picker only shows models it has heard of, and doesn't ask for any.
    'tells VS Code of its models after a restart': () => until(() => announced, 30_000),
    'goes on with a chat after a restart': async () => {
      await loadModels();
      const chat = lasting();
      chat.messages = [user(script({ say: 'Before.' })), vscode.LanguageModelChatMessage.Assistant('Before.')];
      assert.equal(await chat.ask(script({ say: 'After.' })), 'After.');
      const last = (await heard()).at(-1);
      assert.ok(!told(last).includes(REPLAY));
      assert.deepEqual(said(last), ['Before.']);
    },
  },
};

/** VS Code calls this before it starts the extension under test. */
export function activate(context: vscode.ExtensionContext): void {
  memento = context.globalState;
  vscode.lm.onDidChangeChatModels(() => (announced = true));
  if (AGY_ALONE) void run().then(() => note('Done.'), (error: unknown) => note(String(error))).finally(() => vscode.commands.executeCommand('workbench.action.quit'));
}

/** VS Code calls this when it runs tests; it throws when one failed. */
export async function run(): Promise<void> {
  if (AGY_PART === 'signedOut') await until(() => installed() !== undefined, START_MS);
  else if (AGY_PART !== 'afterRestart') await loadModels();
  let failed = 0;
  for (const [name, test] of Object.entries(parts[AGY_PART]).filter(([name]) => new RegExp(AGY_ONLY).test(name))) {
    const started = Date.now();
    try {
      await heard();
      await within(test(), TEST_MS);
      note(`ok ${name} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
    } catch (error) {
      failed++;
      note(`FAILED ${name}: ${error instanceof Error ? error.stack : String(error)}`);
    }
  }
  assert.equal(failed, 0, `${failed} failed`);
}

async function loadModels(): Promise<void> {
  await until(async () => (models = await vscode.lm.selectChatModels({ vendor: VENDOR })).length > 0, START_MS);
  note(`models: ${models.map(({ id, maxInputTokens }) => `${id} ${maxInputTokens}`).join(', ')}`);
}

/** The chat from before the restart that goes on after it. */
function lasting(): Chat {
  const chat = new Chat(models[0], copilotTools());
  chat.id = 'lasting';
  return chat;
}

function chatOn(model: vscode.LanguageModelChat, settings: Settings, tools: Tool[] = copilotTools()): Chat {
  const chat = new Chat(model, tools);
  chat.settings = settings;
  return chat;
}

/** Which of its own tools do their work in a permission mode, and what the chat shows. Nobody answers here when it asks: VS Code shows no dialogs to tests. */
async function own(permissionMode: string): Promise<{ done: string[]; text: string }> {
  const fileOf = (name: string) => join(workspace, `${permissionMode}-${name}.txt`);
  const calls: Step['call'] = [
    ['write_file', { Path: fileOf('edited'), Content: 'x\n' }],
    ['run_command', { CommandLine: `echo x > "${fileOf('ran')}"`, WaitMsBeforeAsync: 5000 }],
  ];
  const chat = chatOn(models[0], { permissionMode });
  let text = '';
  for (const call of calls) text += await chat.ask(script({ call: [call] }, { say: 'That was all.' }));
  note(JSON.stringify(text));
  return { done: ['edited', 'ran'].filter((name) => existsSync(fileOf(name))), text };
}

function lines(count: number): string {
  return Array.from({ length: count }, (_, i) => `ş line ${i} of a long text`).join('\n');
}

function callsOf(chat: Chat): [string, object][] {
  return chat.calls.map(({ name, input }) => [name, input]);
}

function namesOf(request: GeminiRequest | undefined): string[] {
  return (request?.tools ?? []).map(({ name }) => name);
}

/** All text of the conversation, as the model was sent it. */
function told(request: GeminiRequest | undefined): string {
  return (request?.contents ?? []).map(({ parts }) => textOf(parts)).join('\n');
}

/** The text of the model's own messages. */
function said(request: GeminiRequest | undefined): string[] {
  return (request?.contents ?? []).filter(({ role }) => role === 'model').map(({ parts }) => textOf(parts)).filter(Boolean);
}

/** What the tools of the last round returned. */
function results(request: GeminiRequest | undefined): string {
  return (request?.contents.at(-1)?.parts ?? []).flatMap((part) => stringsIn(part.functionResponse?.response)).join('\n');
}

/** The servers this window runs. */
function servers(): number[] {
  return readdirSync(join(AGY_STORAGE, 'servers')).map((file) => Number(file.split('-')[0]));
}

function installed(): Server | undefined {
  const dir = join(AGY_STORAGE, 'runtime');
  const marker = (existsSync(dir) ? readdirSync(dir) : []).map((version) => join(dir, version, 'server.json')).find((file) => existsSync(file));
  return marker ? (JSON.parse(readFileSync(marker, 'utf8')) as Server) : undefined;
}

function note(line: string): void {
  appendFileSync(AGY_RESULTS, `  ${line}\n`);
}

async function until(done: () => boolean | Promise<boolean>, ms: number): Promise<void> {
  for (const start = Date.now(); !(await done()); await sleep(100)) assert.ok(Date.now() - start < ms, `It took over ${ms / 1000} s.`);
}

function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([promise, sleep(ms).then(() => assert.fail(`It took over ${ms / 1000} s.`))]);
}

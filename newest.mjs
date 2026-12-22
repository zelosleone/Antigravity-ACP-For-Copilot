// Puts the newest Antigravity ACP server in the ACP registry into src/server.json, the one this
// extension installs. The daily check (.github/workflows/upstream.yml) does so and then runs the tests.
import { readFileSync, writeFileSync } from 'node:fs';

const REGISTRY = 'https://raw.githubusercontent.com/agentclientprotocol/registry/main/antigravity-acp/agent.json';
const FILE = 'src/server.json';
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));

const response = await fetch(REGISTRY);
if (!response.ok) throw new Error(`The ACP registry answered with HTTP ${response.status}.`);
const { version, distribution } = await response.json();
const current = read(FILE);
const known = version === current.version && JSON.stringify(distribution) === JSON.stringify(current.distribution);
// A known one stays as it is, with the first version of this extension that passed the tests with it.
if (!known) writeFileSync(FILE, `${JSON.stringify({ extension: read('package.json').version, version, distribution }, null, 2)}\n`);
console.log(`Antigravity ACP server ${version}${known ? ', as before' : ` instead of ${current.version}`}`);

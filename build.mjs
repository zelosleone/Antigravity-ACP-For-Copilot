import { build } from 'esbuild';
import { cpSync } from 'node:fs';

// One small ESM file with no runtime dependencies (the SDKs are only used for their types); Google's
// ACP server is downloaded at runtime. `node build.mjs test` builds the end-to-end tests instead.
const options = { bundle: true, platform: 'node', logLevel: 'warning' };
if (process.argv[2] === 'test') {
  await build({ ...options, entryPoints: ['test/main.ts'], outfile: 'out/test/main.mjs', format: 'esm', target: 'node22', packages: 'external' });
  await build({ ...options, entryPoints: ['test/copilot/suite.ts'], outfile: 'out/test/copilot/suite.js', format: 'cjs', target: 'node20', external: ['vscode'] });
  cpSync('test/copilot/package.json', 'out/test/copilot/package.json');
} else {
  await build({ ...options, entryPoints: ['src/extension.ts'], outfile: 'out/extension.js', format: 'esm', target: 'node20', external: ['vscode'] });
}

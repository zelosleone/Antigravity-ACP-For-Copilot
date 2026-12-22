import type { Block } from './convert.js';

// The server cuts what it passes on to the model, counting UTF-8 bytes. A message loses its end past
// 192,000 of them, and that is where the user's own words are. A tool result past 10,240 loses its middle,
// or all of it for a tool called through call_mcp_tool.
export const MESSAGE_BYTES = 180_000;
export const RESULT_BYTES = 10_000;

/** Takes the middle out of the longest texts until all of them fit in `room`. `save` keeps such a text whole and returns its file. */
export function fit(blocks: Block[], room: number, save: (text: string) => string): Block[] {
  const sizes = blocks.map((block) => (block.type === 'text' ? Buffer.byteLength(block.text) : 0));
  const limit = limitFor(sizes, room);
  return blocks.map((block, i) => (block.type === 'text' && sizes[i] > limit ? { type: 'text', text: shorten(block.text, limit, save(block.text)) } : block));
}

// The size to cut longer texts to so that they fit next to the shorter ones.
function limitFor(sizes: number[], room: number): number {
  let left = room;
  for (const [i, size] of [...sizes].sort((a, b) => a - b).entries()) {
    const share = left / (sizes.length - i);
    if (size > share) return share;
    left -= size;
  }
  return room;
}

function shorten(text: string, size: number, file: string): string {
  const bytes = Buffer.from(text);
  const note = `\n<truncated in the middle; the whole text, ${bytes.length} bytes, is in the file ${file}>\n`;
  const half = Math.max(0, Math.floor((size - Buffer.byteLength(note)) / 2));
  // A character cut in two at the edge goes.
  const start = bytes.subarray(0, half).toString().replace(/\uFFFD+$/, '');
  const end = bytes.subarray(bytes.length - half).toString().replace(/^\uFFFD+/, '');
  return start + note + end;
}

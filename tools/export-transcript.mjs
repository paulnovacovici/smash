#!/usr/bin/env node
// Render a Claude Code session JSONL into a readable plain-text transcript.
//   node tools/export-transcript.mjs <session.jsonl> <out.txt>
import { createReadStream, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [, , SRC, OUT] = process.argv;
if (!SRC || !OUT) { console.error('usage: export-transcript.mjs <session.jsonl> <out.txt>'); process.exit(2); }

const lines = [];
const rl = createInterface({ input: createReadStream(SRC), crlfDelay: Infinity });

const hr = (c = '=') => c.repeat(78);
const clip = (s, n) => (s.length > n ? s.slice(0, n) + `\n… [${s.length - n} more characters truncated]` : s);

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const out = [];
  for (const b of content) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && b.text) out.push(b.text);
    else if (b.type === 'thinking') { /* omitted from the export */ }
    else if (b.type === 'tool_use') {
      const inp = JSON.stringify(b.input ?? {});
      out.push(`    [tool: ${b.name}] ${clip(inp, 600)}`);
    } else if (b.type === 'tool_result') {
      const c = b.content;
      const s = typeof c === 'string' ? c
        : Array.isArray(c) ? c.map((x) => (x?.type === 'text' ? x.text : `<${x?.type}>`)).join('\n')
        : JSON.stringify(c ?? '');
      out.push(`    [result] ${clip(String(s), 900)}`);
    } else if (b.type === 'image') out.push('    [image]');
  }
  return out.join('\n');
}

let turn = 0;
rl.on('line', (raw) => {
  let d;
  try { d = JSON.parse(raw); } catch { return; }
  const ts = d.timestamp ? new Date(d.timestamp).toISOString().replace('T', ' ').slice(0, 19) : '';

  if (d.type === 'user') {
    const msg = d.message?.content;
    const body = textOf(msg).trim();
    if (!body) return;
    // tool results arrive as "user" rows; only head a new turn on a real human message
    const isToolResult = Array.isArray(msg) && msg.some((b) => b?.type === 'tool_result');
    if (isToolResult) { lines.push(body); return; }
    turn++;
    lines.push('', hr(), `USER  [${ts}]`, hr(), '', body, '');
  } else if (d.type === 'assistant') {
    const body = textOf(d.message?.content).trim();
    if (!body) return;
    lines.push('', hr('-'), `ASSISTANT  [${ts}]`, hr('-'), '', body, '');
  } else if (d.type === 'system') {
    const body = (typeof d.content === 'string' ? d.content : textOf(d.content)).trim();
    if (body) lines.push(`\n  <system> ${clip(body, 400)}\n`);
  }
});

rl.on('close', () => {
  const header = [
    hr(),
    'SMASH — full build conversation transcript',
    `source: ${SRC}`,
    `exported: ${new Date().toISOString()}`,
    '',
    'Assistant reasoning blocks are omitted. Tool calls and results are included but',
    'truncated (600 chars for calls, 900 for results) to keep this readable.',
    hr(),
    '',
  ].join('\n');
  writeFileSync(OUT, header + lines.join('\n') + '\n');
  console.log(`wrote ${OUT} (${turn} user turns)`);
});

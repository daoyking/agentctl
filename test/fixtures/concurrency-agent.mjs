import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const prompt = args.includes('-p') ? args[args.indexOf('-p') + 1] : args.join(' ');
let payload;
try {
  payload = JSON.parse(prompt);
} catch {
  payload = { id: prompt, ms: 100 };
}

const { id = 'task', ms = 100, logDir = '', fail = false } = payload;
if (logDir) {
  mkdirSync(logDir, { recursive: true });
  appendFileSync(join(logDir, 'events.jsonl'), JSON.stringify({ id, event: 'start', at: Date.now() }) + '\n', 'utf8');
}
await new Promise((resolve) => setTimeout(resolve, ms));
if (logDir) {
  appendFileSync(join(logDir, 'events.jsonl'), JSON.stringify({ id, event: 'end', at: Date.now() }) + '\n', 'utf8');
}
if (fail) {
  process.stderr.write(`intentional failure: ${id}\n`);
  process.exit(1);
}
process.stdout.write(JSON.stringify({ ok: true, id, pid: process.pid }) + '\n');

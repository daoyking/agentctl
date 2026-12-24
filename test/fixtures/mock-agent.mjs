import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const prompt = args.includes('-p') ? args[args.indexOf('-p') + 1] : args.join(' ');
writeFileSync('mock-output.txt', `echo: ${prompt}\n`, 'utf8');
process.stdout.write(JSON.stringify({ ok: true, prompt, pid: process.pid }) + '\n');

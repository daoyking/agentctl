import { randomBytes } from 'node:crypto';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function ulid(prefix: string): string {
  let time = Date.now();
  let timePart = '';
  for (let i = 0; i < 10; i++) {
    timePart = CROCKFORD[time % 32] + timePart;
    time = Math.floor(time / 32);
  }
  let randPart = '';
  for (const byte of randomBytes(16)) {
    randPart += CROCKFORD[byte & 31];
  }
  return `${prefix}_${timePart}${randPart}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

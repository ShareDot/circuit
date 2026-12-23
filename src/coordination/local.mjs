import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { need } from './state.mjs';

export const receiptName = ({ role, slice }) => `circuit-${Buffer.from(JSON.stringify([role, slice])).toString('base64url')}.json`;
export function readReceipt(path, legacy, input, command) {
  if (input.generation !== undefined || command === 'claim') return {};
  const file = existsSync(path) ? path : legacy;
  if (!existsSync(file)) return {};
  let value;
  try { value = JSON.parse(readFileSync(file, 'utf8')); }
  catch { throw new Error('receipt is damaged; use status --json and supply the correct generation explicitly'); }
  need(value.role === input.role && value.slice === input.slice, 'receipt identity differs; supply the correct generation explicitly');
  return value;
}
export function atomicReceipt(path, value, { write = writeFileSync, rename = renameSync } = {}) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    write(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    rename(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

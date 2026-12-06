import { describe, expect, it } from 'vitest';

import { redactToolObservation } from '../../src/core/operations/credential-redaction.js';
import { maskSensitiveInput } from '../../src/core/privacy/filter.js';

const PRIVACY_CONFIG = {
  excludePatterns: ['password', 'secret', 'api_key', 'token', 'bearer'],
  anonymize: false,
  privateTags: { enabled: true, marker: '[PRIVATE]', preserveLineCount: false, supportedFormats: ['xml'] }
};

const bashRow = (command: string) => JSON.stringify({ toolName: 'Bash', toolInput: { command }, toolOutput: 'ok', success: true });
const commandOf = (row: string) => JSON.parse(row).toolInput.command as string;

let seed = 323;
function random(): number {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)];
const alnum = (n: number) => Array.from({ length: n }, () => pick([...'abcdefghijklmnopqrstuvwxyz0123456789'])).join('');

/** Lines of commands, some ending in a secret option and its value, split by characters JSON escapes. */
function randomCommand(): string {
  const option = () => pick(['--token ', '--password ', '--my-secret-x ', '--api-key=', '--bearer ']);
  const value = () => pick([alnum(8), `${alnum(4)}<private>${alnum(3)}</private>`, '<private>x</private>', `${alnum(5)}\\${alnum(2)}`]);
  const line = () => pick([`echo ${alnum(3)}`, `gh auth ${option()}${value()}`, `${alnum(3)} ${option()}${value()}`]);
  const separator = () => pick(['\n', '\r\n', '\t', '" ', '"', '\n\n']);
  return Array.from({ length: 1 + Math.floor(random() * 4) }, () => line() + separator()).join('') + pick(['', 'echo done']);
}

/** The row the hook stores for `command`: tool input filtered value by value. */
const hookStoredRow = (command: string) => JSON.stringify({
  toolName: 'Bash', toolInput: maskSensitiveInput({ command }, PRIVACY_CONFIG), toolOutput: 'ok', success: true
});

describe('redactToolObservation with a CLI secret option before a JSON escape (#323)', () => {
  it('ends the value at the marker, keeping the newline and the next line', () => {
    const command = commandOf(redactToolObservation(bashRow('gh auth --token [REDACTED]\necho done')));

    expect(command).toContain('[REDACTED]\necho done');
    expect(command.startsWith('gh auth --token [REDACTED]')).toBe(true);
  });

  it('ends the value at a tab or a quote after the marker too', () => {
    expect(commandOf(redactToolObservation(bashRow('a --password [REDACTED]\t" && X')))).toContain('[REDACTED]\t" && X');
    expect(commandOf(redactToolObservation(bashRow('--my-secret-x [REDACTED]"``` y')))).toContain('[REDACTED]"``` y');
  });

  it('leaves a row the hook stored as it is', () => {
    for (const raw of [
      'gh auth --token abc123\necho done',
      'gh auth --token abc123\r\necho done',
      'a --password hunter2\t" && X',
      '--my-secret-x s3cr3t"``` y',
      'login --api-key k1\necho a\n--token k2\necho b',
      'x --token <private>abc</private>\necho done'
    ]) {
      const stored = hookStoredRow(raw);
      expect(redactToolObservation(stored), raw).toBe(stored);
    }
  });

  it('leaves random rows the hook stored as they are', () => {
    const changed: string[] = [];
    for (let i = 0; i < 500; i++) {
      const stored = hookStoredRow(randomCommand());
      if (redactToolObservation(stored) !== stored) changed.push(stored);
    }

    expect(changed).toEqual([]);
  });

  it('still hides a raw credential that runs on past an escape', () => {
    const command = commandOf(redactToolObservation(bashRow('gh auth --token abc123\necho done\nls')));

    expect(command).not.toContain('abc123');
    expect(command).not.toContain('echo');
    expect(command).toContain('\nls');
  });
});

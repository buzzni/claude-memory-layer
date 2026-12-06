import { describe, expect, it } from 'vitest';

import { redactToolObservation, redactToolObservationAsText } from '../../src/core/operations/credential-redaction.js';
import { applyPrivacyFilter, maskSensitiveInput } from '../../src/core/privacy/filter.js';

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
  const value = () => pick([alnum(8), `${alnum(4)}<private>${alnum(3)}</private>`, '<private>x</private>', `${alnum(5)}\\${alnum(2)}`, `"${alnum(6)}`]);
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
      'x --token <private>abc</private>\necho done',
      '--my-secret-x "``` y',
      'a --token "\necho done',
      '--password [REDACTED][PRIVATE]" && X'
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

  it('does not start a value at the escaped quote after an option or a keyword, so a quoted credential stays hidden', () => {
    for (const [raw, ...credential] of [
      ['token="abc123def"', 'abc123def'],
      ['api_key: "k9f8e7d6c5"', 'k9f8e7d6c5'],
      ['AWS_SECRET_ACCESS_KEY="wJalrXUtnFEMI"', 'wJalrXUtnFEMI'],
      ['--token "abc1 def2" x', 'abc1', 'def2']
    ]) {
      const command = commandOf(redactToolObservation(bashRow(raw)));
      for (const part of credential) expect(command, raw).not.toContain(part);
    }
  });

  it('keeps the result of reading the row as text for a value whose JSON reading shows what the value filtered on its own hides', () => {
    // Reading the row as JSON, `password=abc` takes the backslash of the
    // closing quote, and the value filter no longer sees a quoted value.
    expect(commandOf(redactToolObservation(bashRow('--token "hunter2 password=abc"')))).toBe('--token [REDACTED] [REDACTED]');
    // An earlier pass takes the option away, and the value then ends at the tab after the marker.
    expect(commandOf(redactToolObservation(bashRow('--token \\"--password\t<private></private>hunter2')))).toBe('--token [REDACTED]');
  });

  it('still hides a raw credential that runs on past an escape', () => {
    const command = commandOf(redactToolObservation(bashRow('gh auth --token abc123\necho done\nls')));

    expect(command).not.toContain('abc123');
    expect(command).not.toContain('echo');
    expect(command).toContain('\nls');
  });
});

/**
 * Random text of a tool value: credentials, markers, tags of the three
 * formats, code and characters JSON escapes. Plain text is written in CJK
 * characters, each used once per row, so whether one was masked is exact.
 */
const FIRST_TRACKED = 0x4e00;
let nextTracked = FIRST_TRACKED;
const tracked = () => Array.from({ length: 1 + Math.floor(random() * 4) }, () => String.fromCharCode(nextTracked++)).join('');
const FRAGMENTS: Array<() => string> = [
  tracked, tracked, tracked, tracked,
  () => pick(['\n', '\r\n', '\t', '\f', '\v', '"', "'", '\\', ' ', '\u0001']),
  () => pick(['<private>', '</private>', '[private]', '[/private]', '<!-- private -->', '<!-- /private -->']),
  () => pick(['`', '```', '```\n', '`code`']),
  () => pick(['--token ', '--password=', '--my-secret-x ', '--api-key=', '--bearer ', '--client_secret ', '--token "']),
  () => pick(['password=', 'api_key: ', 'token=', 'secret: ', 'AWS_SECRET_ACCESS_KEY=']),
  () => pick([`Bearer ${alnum(20)}`, `ghp_${alnum(36)}`, `accessToken: "${alnum(14)}"`, '-----BEGIN PRIVATE KEY-----', '-----END PRIVATE KEY-----', 'https://user:pw@host/', 'https://h.example/x\n']),
  () => pick(['[PRIVATE]', '[REDACTED]', '[PRIVATE: unclosed]', '[redacted]', '[REDACTED][PRIVATE]']),
  () => pick(['<private></private>', '\\"', '"', '\t', ' password=', '--password\t', '[REDACTED]\t', '[PRIVATE]"']),
  () => `"${tracked()} ${tracked()}"`,
  () => `--token "${tracked()} password=${tracked()}"`
];
const randomText = () => Array.from({ length: Math.floor(random() * 10) }, () => pick(FRAGMENTS)()).join('');
const trackedIn = (text: string) => Array.from(text).filter((ch) => ch.charCodeAt(0) >= FIRST_TRACKED && ch.charCodeAt(0) < nextTracked);

/** A value filtered on its own until it settles, as the repair filters each value. */
function valueAlone(value: string): string {
  let current = value;
  for (let pass = 0; pass < 100; pass++) {
    const next = applyPrivacyFilter(current, PRIVACY_CONFIG, { collapseMarkers: false, maskUnclosed: false }).content;
    if (next === current) break;
    current = next;
  }
  return current;
}

describe('redactToolObservation against reading the row as text (#323)', () => {
  it('shows a character the value filtered on its own hides only where reading the row as text shows it too, and a second run changes nothing', () => {
    const shownMore: Array<{ row: string; char: string }> = [];
    for (let i = 0; i < 400; i++) {
      nextTracked = FIRST_TRACKED;
      const values = [randomText(), randomText(), randomText()];
      const row = JSON.stringify({ toolName: 'Bash', toolInput: { command: values[0], description: values[1] }, toolOutput: values[2], success: true });
      const asText = redactToolObservationAsText(row);
      const redacted = redactToolObservation(row);

      expect(() => JSON.parse(redacted)).not.toThrow();
      expect(redactToolObservation(redacted)).toBe(redacted);
      for (const char of trackedIn(redacted)) {
        if (asText.includes(char)) continue;
        if (!valueAlone(values.find((value) => value.includes(char))!).includes(char)) shownMore.push({ row, char });
      }
    }

    expect(shownMore).toEqual([]);
  });
});

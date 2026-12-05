import { describe, expect, it } from 'vitest';
import { applyPrivacyFilter, applyPrivacyFilterUntilSettled, maskSensitiveInput } from '../../src/core/privacy/index.js';
import type { Config } from '../../src/core/types.js';

/**
 * Masking one part can uncover another, so every storage path filters text
 * until the filter changes nothing (#311). One pass stored a credential URL
 * glued to the token before it, and a private section a credential match made
 * live by taking the code fence that hid it.
 */

const privacy: Config['privacy'] = {
  excludePatterns: ['password', 'secret', 'api_key', 'token', 'bearer'],
  anonymize: false,
  privateTags: { enabled: true, marker: '[PRIVATE]', preserveLineCount: false, supportedFormats: ['xml'] }
};

const TOKEN_THEN_URL = `see ghp_${'a1'.repeat(18)}postgres://admin:pw-orchid@db.internal/app`;
const FENCE_THEN_TAGS = 'api_key: ``` <private>secret-orchid</private>```';

/** A tag assembled from a tag split by another, `depth` times: each pass of the filter takes one level apart. */
function assembledTag(depth: number): string {
  let tag = '<private>';
  for (let i = 0; i < depth; i++) tag = tag.replace('<private>', '<pri<private></private>vate>');
  return tag;
}

describe('applyPrivacyFilterUntilSettled (#311)', () => {
  it('masks a credential URL that one pass leaves whole after the token it runs on from', () => {
    // The URL rule needs a word boundary before the scheme, and `ghp_…postgres`
    // has none; masking the token makes one.
    expect(applyPrivacyFilter(TOKEN_THEN_URL, privacy).content).toContain('pw-orchid');
    expect(applyPrivacyFilterUntilSettled(TOKEN_THEN_URL, privacy).content).toBe('see [REDACTED] ');
  });

  it('masks the private section a credential match made live by taking the code fence that hid it', () => {
    expect(applyPrivacyFilter(FENCE_THEN_TAGS, privacy).content).toContain('secret-orchid');
    expect(applyPrivacyFilterUntilSettled(FENCE_THEN_TAGS, privacy).content).toBe('[REDACTED] [PRIVATE]\n```');
  });

  it('adds up what every pass found', () => {
    const once = applyPrivacyFilter(FENCE_THEN_TAGS, privacy).metadata;
    const { content, metadata } = applyPrivacyFilterUntilSettled(FENCE_THEN_TAGS, privacy);

    expect(once).toMatchObject({ hasPrivateTags: false, privateTagCount: 0 });
    expect(metadata).toEqual({
      hasPrivateTags: true,
      privateTagCount: 1,
      patternMatchCount: once.patternMatchCount,
      originalLength: FENCE_THEN_TAGS.length,
      filteredLength: content.length,
      hasUnmatchedTags: false
    });
  });

  it('returns one pass as it is when that pass settles the text', () => {
    for (const text of ['plain prose, nothing to hide', 'a <private>b</private> c', 'token=abc123 done']) {
      expect(applyPrivacyFilterUntilSettled(text, privacy)).toEqual(applyPrivacyFilter(text, privacy));
    }
  });

  // With the text after an unclosed tag kept, as the repair filters, each
  // pass takes one level of a tag assembled from split tags apart. Masked, the
  // text after the first opening tag is gone in one pass.
  const keepUnclosed = { maskUnclosed: false };

  it('masks text still changing after the last pass whole, as a private section', () => {
    const { content, metadata } = applyPrivacyFilterUntilSettled(`a ${assembledTag(150)} hidden b</private> c`, privacy, keepUnclosed);

    expect(content).toBe('[PRIVATE]\n');
    expect(metadata).toMatchObject({ hasPrivateTags: true, filteredLength: content.length });
    for (const options of [{}, keepUnclosed, { collapseMarkers: false }]) {
      expect(applyPrivacyFilterUntilSettled(content, privacy, options).content).toBe(content);
    }
  });

  it('allows as many passes as the repair does', () => {
    // A tag split 98 deep takes 98 passes apart, a 99th masks the section and a
    // 100th finds nothing to change. Split 99 deep, the 100th pass masks the
    // section and no pass is left to show the text would not change again.
    const text = (depth: number) => `PUBLIC head ${assembledTag(depth)} hidden</private> PUBLIC tail`;

    expect(applyPrivacyFilterUntilSettled(text(98), privacy, keepUnclosed).content).toBe('PUBLIC head [PRIVATE]\nPUBLIC tail');
    expect(applyPrivacyFilterUntilSettled(text(99), privacy, keepUnclosed).content).toBe('[PRIVATE]\n');
  });

  it('settles tool input string values, keeping the lines around a marker', () => {
    const masked = maskSensitiveInput({ command: TOKEN_THEN_URL, note: `${FENCE_THEN_TAGS}\nnext line` }, privacy);

    expect(masked).toEqual({ command: 'see [REDACTED][REDACTED]', note: '[REDACTED] [PRIVATE]```\nnext line' });
  });
});

// Random text mixing every kind of thing the filter masks, compared with one
// pass, which is what every storage path stored before #311. Plain text is
// written in CJK characters, each used once per text, so where a shown one
// came from is exact.
describe('applyPrivacyFilterUntilSettled over random text', () => {
  let seed = 311;
  const random = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)];
  const alnum = (n: number) => Array.from({ length: n }, () => pick([...'abcdefghijklmnopqrstuvwxyz0123456789'])).join('');
  const FIRST_TRACKED = 0x4e00;
  let nextTracked = FIRST_TRACKED;
  const tracked = () => Array.from({ length: 1 + Math.floor(random() * 4) }, () => String.fromCharCode(nextTracked++)).join('');

  const FRAGMENTS: Array<() => string> = [
    tracked, tracked, tracked, () => ' ', () => '\n', () => '"', () => "'", () => 'word',
    // Tags in the three formats, nested and assembled from split tags.
    () => '<private>', () => '</private>', () => '<private>', () => '</private>', () => '<PRIVATE>', () => '</Private>',
    () => '[private]', () => '[/private]', () => '<!-- private -->', () => '<!-- /private -->',
    () => `<private>${tracked()}<private>${tracked()}</private>`, () => assembledTag(1 + Math.floor(random() * 6)),
    // Code spans and fences.
    () => '`', () => '```', () => '`code`', () => '```\n',
    // Every credential rule: keyword assignments, camelCase literals, CLI options, URLs, vendor prefixes.
    () => 'password=', () => 'api_key: ', () => 'token=', () => 'secret: ', () => 'db_password = "', () => "apiKey: '",
    () => `accessToken: "${alnum(16)}"`, () => `Bearer ${alnum(20)}`, () => 'AWS_ACCESS_KEY_ID=', () => 'AWS_SECRET_ACCESS_KEY=',
    () => '-----BEGIN PRIVATE KEY-----', () => '-----END PRIVATE KEY-----',
    () => `ghp_${alnum(36)}`, () => `sk-${alnum(48)}`, () => `hf_${alnum(30)}`, () => `gho_${alnum(36)}`, () => `github_pat_${alnum(50)}`,
    () => `sk-ant-${alnum(20)}`, () => `glpat-${alnum(20)}`, () => `xoxb-${alnum(10)}`, () => `AKIA${alnum(16).toUpperCase()}`,
    () => '--token ', () => '--api-key=', () => '--db-password "', () => 'echo ', () => '=',
    () => `postgres://admin:${alnum(8)}@`, () => `https://u:${alnum(8)}@host/x`, () => 'https://dash.example.com/login\n', () => `${alnum(4)}!9${alnum(4)}\n`,
    () => alnum(12), () => 'password', () => 'secret', () => 'bearer', () => 'token', () => 'passphrase=',
    // Markers.
    () => '[PRIVATE]', () => '[REDACTED]', () => '[PRIVATE: unclosed]', () => '[REDACTED: unclosed]'
  ];

  const CONFIGS: Array<Config['privacy']> = [
    privacy,
    { ...privacy, excludePatterns: [...privacy.excludePatterns, 'passphrase'] },
    { ...privacy, excludePatterns: [] },
    { ...privacy, privateTags: { ...privacy.privateTags, marker: '[REDACTED]', supportedFormats: ['xml', 'bracket', 'comment'] } }
  ];
  const OPTIONS = [{}, { collapseMarkers: false }, { maskUnclosed: false }, { maskUnclosed: false, nestTags: false }];

  /** The text of a filtered string: markers and whitespace are not text, so `D` is not shown by `[REDACTED]`. */
  const textOf = (value: string) => value.replace(/\[(?:PRIVATE|REDACTED)(?:: unclosed)?\]/g, '').replace(/\s+/g, '');

  /**
   * The rest of a marker the text held literally, which a credential value
   * running into it takes apart up to its space: one pass showed it as part
   * of that marker, and does the same to the text one pass left.
   */
  const withoutRestOfLiteralMarker = (original: string, settled: string) =>
    (/\[(?:PRIVATE|REDACTED): unclosed\]/.test(original) ? settled.replace(/(?<=\[(?:PRIVATE|REDACTED)\]\s*)unclosed\]/g, '') : settled);

  /** Whether `settled` shows only characters `once` shows, in the same order. */
  function showsNoMoreThan(once: string, settled: string): boolean {
    const shown = textOf(once);
    let at = 0;
    for (const char of textOf(settled)) {
      at = shown.indexOf(char, at) + 1;
      if (at === 0) return false;
    }
    return true;
  }

  it('shows nothing one pass hid, changes nothing on a second run, and keeps every flag one pass set', () => {
    const shown: string[] = [];
    const unsettled: string[] = [];
    const unflagged: string[] = [];
    for (let i = 0; i < 6000; i++) {
      nextTracked = FIRST_TRACKED;
      const original = Array.from({ length: Math.floor(random() * 14) }, () => pick(FRAGMENTS)()).join('');
      const config = pick(CONFIGS);
      const options = pick(OPTIONS);
      const once = applyPrivacyFilter(original, config, options);
      const settled = applyPrivacyFilterUntilSettled(original, config, options);

      const shownByPosition = Array.from({ length: nextTracked - FIRST_TRACKED }, (_, k) => String.fromCharCode(FIRST_TRACKED + k))
        .some((char) => settled.content.includes(char) && !once.content.includes(char));
      if (shownByPosition || !showsNoMoreThan(once.content, withoutRestOfLiteralMarker(original, settled.content))) shown.push(original);
      if (applyPrivacyFilterUntilSettled(settled.content, config, options).content !== settled.content) unsettled.push(original);
      const { metadata: before } = once;
      const { metadata: after } = settled;
      if ((before.hasPrivateTags && !after.hasPrivateTags) || (before.hasUnmatchedTags && !after.hasUnmatchedTags)
        || after.privateTagCount < before.privateTagCount || after.patternMatchCount < before.patternMatchCount) unflagged.push(original);
    }
    expect(shown).toEqual([]);
    expect(unsettled).toEqual([]);
    expect(unflagged).toEqual([]);
  });

  it('shows no marker letter as text', () => {
    expect(showsNoMoreThan('[REDACTED] ', 'D')).toBe(false);
  });

  it('can leave the rest of a marker the text held literally, as one pass does to what one pass left', () => {
    const text = `ghp_${'a1'.repeat(18)}postgres://admin:pw-orchid@[PRIVATE: unclosed]tail`;
    const once = applyPrivacyFilter(text, privacy).content;

    expect(once).toBe('[REDACTED] postgres://admin:pw-orchid@[PRIVATE: unclosed]tail');
    expect(applyPrivacyFilterUntilSettled(text, privacy).content).toBe('[REDACTED] unclosed]tail');
    expect(applyPrivacyFilter(once, privacy).content).toBe('[REDACTED] unclosed]tail');
    expect(showsNoMoreThan(once, withoutRestOfLiteralMarker(text, '[REDACTED] unclosed]tail'))).toBe(true);
  });
});

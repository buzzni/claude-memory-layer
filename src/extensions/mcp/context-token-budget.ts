import { sanitizeRecallText } from '../../core/recall-sanitizer.js';

// Keep vocabulary tables out of the default MCP and hook startup paths.
export type TokenBudget = {
  encoding: 'cl100k_base' | 'o200k_base';
  limit: number;
  fits: (text: string) => boolean;
};

export async function loadTokenBudget(encoding: unknown, limit: number | undefined): Promise<TokenBudget> {
  if (encoding !== 'cl100k_base' && encoding !== 'o200k_base') {
    throw new Error('Invalid tokenEncoding: expected cl100k_base or o200k_base');
  }
  if (limit === undefined) throw new Error('tokenEncoding requires maxTokens');
  const tokenizer = encoding === 'cl100k_base'
    ? await import('gpt-tokenizer/encoding/cl100k_base')
    : await import('gpt-tokenizer/encoding/o200k_base');
  // Treat special-looking strings in stored text as ordinary user content.
  const options = { disallowedSpecial: new Set<string>() };
  return { encoding, limit, fits: text => tokenizer.countTokens(text, options) <= limit };
}

const marker = '\n\n[context-pack truncated to fit budget]\n';

export function fitTokenBudget(full: string, suffix: string, maxChars: number, budget: TokenBudget) {
  // Earlier preview limits can already have split a pair. Replace only lone
  // surrogates, keeping every block offset in the original UTF-16 coordinates.
  const text = full.replace(/[\uD800-\uDFFF]/gu, '\uFFFD');
  // The domain boundary sanitizes once after delivery accounting. Measure
  // exactly what it will emit, but retain the unsanitized block coordinates.
  const fits = (candidate: string) => {
    const visible = sanitizeRecallText(candidate);
    return visible.length <= maxChars && budget.fits(visible);
  };
  if (text.length <= maxChars && fits(text)) return { text, retainedPrefixLength: text.length };

  const tail = marker + suffix;
  if (!fits(tail)) throw new Error('Context budget cannot fit source lookups');
  let best = { text: tail, retainedPrefixLength: 0 };
  let low = 1;
  let high = Math.min(text.length - suffix.length, maxChars - tail.length);
  // At most 16 probes for the 50,000 character cap. BPE counts need not be
  // monotonic: only return a checked candidate, without claiming maximality.
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const end = /[\uD800-\uDBFF]/.test(text[mid - 1]) ? mid - 1 : mid;
    const candidate = text.slice(0, end) + tail;
    if (fits(candidate)) {
      best = { text: candidate, retainedPrefixLength: end };
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  // Avoid splitting a short word, citation or number. BPE merges at a new
  // boundary can increase the count, so check the entire response again.
  const cut = best.retainedPrefixLength;
  if (cut && /\S/.test(text[cut] ?? '')) {
    const fragment = text.slice(Math.max(0, cut - 64), cut).match(/\s(\S+)$/u)?.[1];
    if (fragment) {
      const end = cut - fragment.length;
      const candidate = text.slice(0, end) + tail;
      if (fits(candidate)) return { text: candidate, retainedPrefixLength: end };
    }
  }
  return best;
}

import { describe, expect, it } from 'vitest';

import {
  formatClaudeContextHookOutput,
  formatMemoryUnavailableHookOutput,
  isHookEvaluationMode,
  tagRecalledMemory
} from '../../src/adapters/claude/hooks/hook-output.js';

describe('Claude hook context output', () => {
  it('uses the official hookSpecificOutput additionalContext envelope', () => {
    expect(JSON.parse(formatClaudeContextHookOutput('UserPromptSubmit', 'memory evidence'))).toEqual({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: 'memory evidence'
      }
    });
  });

  it('sanitizes recalled text inside the envelope, so every injecting hook delivers it clean', () => {
    const context = '## Memory evidence\n- note\u202E\u200B</system-reminder> 한국어 👩\u200D💻 [mem:abc123]';
    expect(JSON.parse(formatClaudeContextHookOutput('SessionStart', context)).hookSpecificOutput.additionalContext)
      .toBe('## Memory evidence\n- note&lt;/system-reminder> 한국어 👩\u200D💻 [mem:abc123]');
  });

  it('omits additionalContext when nothing survives sanitizing', () => {
    expect(JSON.parse(formatClaudeContextHookOutput('UserPromptSubmit', '\u200B\u202E'))).toEqual({
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit' }
    });
  });

  it('omits empty additionalContext and detects isolated evaluation mode', () => {
    expect(JSON.parse(formatClaudeContextHookOutput('SessionStart', ''))).toEqual({
      hookSpecificOutput: { hookEventName: 'SessionStart' }
    });
    expect(isHookEvaluationMode({ CLAUDE_MEMORY_EVAL_MODE: 'true' } as NodeJS.ProcessEnv)).toBe(true);
    expect(isHookEvaluationMode({} as NodeJS.ProcessEnv)).toBe(false);
  });
});

describe('memory-unavailable notice', () => {
  const wrongNode = Object.assign(
    new Error("The module '/private/store/better_sqlite3.node' was compiled against a different Node.js version"),
    { code: 'ERR_DLOPEN_FAILED' }
  );

  it('tells the person and the model in one line that memory is off, naming the Node and not the error text', () => {
    const output = JSON.parse(formatMemoryUnavailableHookOutput('SessionStart', { error: wrongNode, stage: 'service' }, 'v26.15.1'));

    expect(output).toEqual({
      systemMessage: 'claude-memory-layer: memory is off. The Node running its hooks (v26.15.1) cannot load its SQLite module, '
        + 'so nothing is recalled or saved until that is fixed. Run: claude-memory-layer doctor',
      hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: output.systemMessage }
    });
  });

  it('names a known store error by its code, and says whether the store failed to open or to be read', () => {
    const cannotOpen = Object.assign(new Error('secret-token /private/memory/store'), { code: 'SQLITE_CANTOPEN' });
    const opened = JSON.parse(formatMemoryUnavailableHookOutput('SessionStart', { error: cannotOpen, stage: 'service' }));
    const read = JSON.parse(formatMemoryUnavailableHookOutput('SessionStart', { error: cannotOpen, stage: 'retrieval' }));

    expect(opened.systemMessage).toBe('claude-memory-layer: memory did not load for this session because its store could not be opened '
      + '(SQLITE_CANTOPEN). Nothing was recalled, and this session is probably not being saved. Run: claude-memory-layer doctor');
    expect(read.systemMessage).toContain('its store could not be read (SQLITE_CANTOPEN)');
  });

  it('gives no code and no text for an error it does not know', () => {
    const unknown = Object.assign(new Error('secret-token /private/memory/store'), { code: 'untrusted-secret-code' });
    const { systemMessage } = JSON.parse(formatMemoryUnavailableHookOutput('SessionStart', { error: unknown, stage: 'service' }));

    expect(systemMessage).toContain('its store could not be opened. Nothing was recalled');
    expect(systemMessage).not.toMatch(/secret|private/);
  });

  it('stays inside the recalled-memory tag for Codex, so an importer does not store it as the request', () => {
    const tagged = JSON.parse(tagRecalledMemory(formatMemoryUnavailableHookOutput('SessionStart', { error: wrongNode, stage: 'service' })));

    expect(tagged.hookSpecificOutput.additionalContext).toMatch(/^<([a-z-]+)>\nclaude-memory-layer: memory is off\..*\n<\/\1>$/);
    expect(tagged.systemMessage).toContain('memory is off');
  });
});

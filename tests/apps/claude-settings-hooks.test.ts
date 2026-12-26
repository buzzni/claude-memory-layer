import { describe, expect, it } from 'vitest';

import {
  buildHookCommand,
  getHooksConfig,
  inspectPluginHookTargets,
  mergePluginHooksIntoSettings,
  parseNodeHookCommand,
  PLUGIN_HOOKS,
  pluginHookCommands,
  removePluginHooksFromSettings,
  type ClaudeSettingsWithHooks
} from '../../src/apps/cli/claude-settings-hooks.js';

describe('Claude Code hook settings helpers', () => {
  it('quotes hook paths so plugin installs work when the path contains spaces', () => {
    expect(buildHookCommand('/tmp/project with spaces/dist', 'user-prompt-submit.js'))
      .toBe("node '/tmp/project with spaces/dist/hooks/user-prompt-submit.js'");

    const complexCommand = buildHookCommand("/tmp/project with $dollars 'quotes' and `ticks`/dist", 'stop.js');
    expect(complexCommand).toContain("'\\''quotes'\\''");
    expect(complexCommand).toContain('$dollars');
    expect(complexCommand).toContain('`ticks`');

    expect(getHooksConfig('/tmp/project with spaces/dist').UserPromptSubmit?.[0].hooks[0].command)
      .toBe("node '/tmp/project with spaces/dist/hooks/user-prompt-submit.js'");
  });

  it('names the given Node in every hook command, bare when its path needs no quoting', () => {
    expect(buildHookCommand('/plugin/dist', 'stop.js', '/opt/homebrew/bin/node'))
      .toBe("/opt/homebrew/bin/node '/plugin/dist/hooks/stop.js'");
    expect(buildHookCommand('/plugin/dist', 'stop.js', '/Users/me/Application Support/node/bin/node'))
      .toBe("'/Users/me/Application Support/node/bin/node' '/plugin/dist/hooks/stop.js'");

    const merged = mergePluginHooksIntoSettings({}, '/plugin/dist', '/opt/homebrew/bin/node');
    for (const [hookName, fileName] of Object.entries(PLUGIN_HOOKS)) {
      expect(merged.hooks?.[hookName]?.[0].hooks[0].command)
        .toBe(`/opt/homebrew/bin/node '/plugin/dist/hooks/${fileName}'`);
    }
  });

  it('reads the Node and the hook file back out of a registered command', () => {
    const target = '/plugin/dist/hooks/stop.js';

    expect(parseNodeHookCommand(`node '${target}'`)).toEqual({ runtime: 'node', target });
    expect(parseNodeHookCommand(`/opt/homebrew/bin/node '${target}'`)).toEqual({ runtime: '/opt/homebrew/bin/node', target });
    expect(parseNodeHookCommand(`'/Users/me/Application Support/node' '${target}'`))
      .toEqual({ runtime: '/Users/me/Application Support/node', target });
    expect(parseNodeHookCommand(`env FOO=1 node '${target}'`)).toBeNull();
    expect(parseNodeHookCommand(`node --inspect '${target}'`)).toBeNull();
    expect(parseNodeHookCommand('node relative/stop.js')).toBeNull();
    expect(parseNodeHookCommand(`bash '${target}'`)).toBeNull();
  });

  it('treats hooks registered with a named Node like any other: current, replaced on install, removed on uninstall', () => {
    const settings = { hooks: getHooksConfig('/opt/claude-memory-layer/dist', '/opt/homebrew/bin/node') };

    expect(inspectPluginHookTargets(settings, '/opt/claude-memory-layer/dist', {
      existsImpl: () => true,
      realpathImpl: (target) => target
    }).every((check) => check.status === 'current')).toBe(true);
    expect(mergePluginHooksIntoSettings(settings, '/opt/claude-memory-layer/dist', '/usr/local/bin/node').hooks)
      .toEqual(getHooksConfig('/opt/claude-memory-layer/dist', '/usr/local/bin/node'));
    expect(removePluginHooksFromSettings(settings, '/opt/claude-memory-layer/dist').hooks).toBeUndefined();
  });

  it('lists the commands registered for this package, and no one else\'s', () => {
    const settings = { hooks: getHooksConfig('/opt/claude-memory-layer/dist', '/opt/homebrew/bin/node') };
    settings.hooks.Stop!.push({ matcher: '', hooks: [{ type: 'command', command: 'node /other/plugin/hooks/stop.js' }] });

    expect(pluginHookCommands(settings, '/opt/claude-memory-layer/dist')).toEqual(
      Object.values(PLUGIN_HOOKS).map((fileName) => `/opt/homebrew/bin/node '/opt/claude-memory-layer/dist/hooks/${fileName}'`)
    );
  });

  it('merges plugin hooks without replacing unrelated hooks in the same categories', () => {
    const settings: ClaudeSettingsWithHooks = {
      theme: 'dark',
      hooks: {
        UserPromptSubmit: [
          {
            matcher: 'existing',
            hooks: [{ type: 'command', command: 'node /other/plugin.js' }]
          }
        ],
        Stop: [
          {
            matcher: 'old-plugin',
            hooks: [{ type: 'command', command: 'node /old/claude-memory-layer/dist/hooks/stop.js' }]
          }
        ]
      }
    };

    const merged = mergePluginHooksIntoSettings(settings, '/new/plugin dist');

    expect(merged.theme).toBe('dark');
    expect(merged.hooks?.UserPromptSubmit).toEqual([
      {
        matcher: 'existing',
        hooks: [{ type: 'command', command: 'node /other/plugin.js' }]
      },
      {
        matcher: '',
        hooks: [{ type: 'command', command: "node '/new/plugin dist/hooks/user-prompt-submit.js'", timeout: 10 }]
      }
    ]);
    expect(merged.hooks?.Stop).toEqual([
      {
        matcher: '',
        hooks: [{ type: 'command', command: "node '/new/plugin dist/hooks/stop.js'" }]
      }
    ]);
  });

  it('registers PreCompact on install, alongside the other hooks', () => {
    const merged = mergePluginHooksIntoSettings({}, '/plugin/dist');

    expect(Object.keys(merged.hooks ?? {}).sort()).toEqual(
      ['PostToolUse', 'PostToolUseFailure', 'PreCompact', 'PreToolUse', 'SessionEnd', 'SessionStart', 'Stop', 'UserPromptSubmit']
    );
    expect(merged.hooks?.PreCompact).toEqual([
      { matcher: '', hooks: [{ type: 'command', command: "node '/plugin/dist/hooks/pre-compact.js'" }] }
    ]);
  });

  it('adds PreCompact when install runs again over an install made before it existed', () => {
    const { PreCompact: _added, ...earlierHooks } = getHooksConfig('/plugin/dist');
    const userPreCompact = { matcher: 'manual', hooks: [{ type: 'command', command: 'node /other/pre-compact-notes.js' }] };

    const merged = mergePluginHooksIntoSettings({ hooks: { ...earlierHooks, PreCompact: [userPreCompact] } }, '/plugin/dist');

    expect(merged.hooks).toEqual({
      ...getHooksConfig('/plugin/dist'),
      PreCompact: [userPreCompact, ...getHooksConfig('/plugin/dist').PreCompact!]
    });
  });

  it('registers PreToolUse for the edit tools only, the tools the hook handles', async () => {
    const { PRE_TOOL_USE_EDIT_TOOLS } = await import('../../src/adapters/claude/hooks/pre-tool-use.js');
    const merged = mergePluginHooksIntoSettings({}, '/plugin/dist');

    expect(merged.hooks?.PreToolUse).toEqual([
      {
        matcher: PRE_TOOL_USE_EDIT_TOOLS.join('|'),
        hooks: [{ type: 'command', command: "node '/plugin/dist/hooks/pre-tool-use.js'" }]
      }
    ]);
  });

  it('adds PreToolUse when install runs again over an earlier install, and uninstall removes it', () => {
    const { PreToolUse: _added, ...earlierHooks } = getHooksConfig('/plugin/dist');
    const userPreToolUse = { matcher: 'Bash', hooks: [{ type: 'command', command: 'node /other/guard.js' }] };

    const merged = mergePluginHooksIntoSettings({ hooks: { ...earlierHooks, PreToolUse: [userPreToolUse] } }, '/plugin/dist');
    expect(merged.hooks?.PreToolUse).toEqual([userPreToolUse, ...getHooksConfig('/plugin/dist').PreToolUse!]);

    expect(removePluginHooksFromSettings(merged, '/plugin/dist').hooks).toEqual({ PreToolUse: [userPreToolUse] });
  });

  it('registers PostToolUseFailure for every tool, since a failed call never reaches PostToolUse', () => {
    const merged = mergePluginHooksIntoSettings({}, '/plugin/dist');

    expect(merged.hooks?.PostToolUseFailure).toEqual([
      { matcher: '', hooks: [{ type: 'command', command: "node '/plugin/dist/hooks/post-tool-use-failure.js'", async: true }] }
    ]);
  });

  it('has Claude Code end a prompt hook that hangs, since the prompt waits for it', () => {
    expect(getHooksConfig('/plugin/dist').UserPromptSubmit).toEqual([
      { matcher: '', hooks: [{ type: 'command', command: "node '/plugin/dist/hooks/user-prompt-submit.js'", timeout: 10 }] }
    ]);
  });

  it.each(['PostToolUse', 'PostToolUseFailure'] as const)('stores a tool call in the background for %s, which returns nothing to wait for', (event) => {
    expect(getHooksConfig('/plugin/dist')[event]?.flatMap((entry) => entry.hooks.map((hook) => hook.async))).toEqual([true]);
  });

  it.each(['SessionStart', 'Stop', 'SessionEnd', 'PreCompact', 'PreToolUse'] as const)('still has Claude Code wait for %s', (event) => {
    expect(getHooksConfig('/plugin/dist')[event]?.flatMap((entry) => entry.hooks)).toEqual([
      { type: 'command', command: expect.any(String) }
    ]);
  });

  it('applies the timeout and background settings when install runs again over an earlier install', () => {
    const earlierHooks = Object.fromEntries(Object.entries(getHooksConfig('/plugin/dist')).map(([event, entries]) => [
      event,
      entries!.map((entry) => ({ ...entry, hooks: entry.hooks.map(({ type, command }) => ({ type, command })) }))
    ]));

    const merged = mergePluginHooksIntoSettings({ hooks: earlierHooks }, '/plugin/dist');

    expect(merged.hooks).toEqual(getHooksConfig('/plugin/dist'));
  });

  it('adds PostToolUseFailure when install runs again over an earlier install, and uninstall removes it', () => {
    const { PostToolUseFailure: _added, ...earlierHooks } = getHooksConfig('/plugin/dist');

    const merged = mergePluginHooksIntoSettings({ hooks: earlierHooks }, '/plugin/dist');
    expect(merged.hooks).toEqual(getHooksConfig('/plugin/dist'));

    expect(removePluginHooksFromSettings(merged, '/plugin/dist').hooks).toBeUndefined();
  });

  it('uninstall removes PreCompact with the other hooks', () => {
    const removed = removePluginHooksFromSettings({ hooks: getHooksConfig('/plugin/dist') }, '/plugin/dist');

    expect(removed.hooks).toBeUndefined();
  });

  it('uninstall removes only claude-memory-layer hook commands and leaves other hooks intact', () => {
    const settings: ClaudeSettingsWithHooks = {
      hooks: {
        SessionStart: [
          {
            matcher: 'keep-and-remove',
            hooks: [
              { type: 'command', command: 'node /opt/claude-memory-layer/dist/hooks/session-start.js' },
              { type: 'command', command: 'node /other/session-start-helper.js' }
            ]
          }
        ],
        PostToolUse: [
          {
            matcher: 'keep',
            hooks: [
              { type: 'command', command: 'node /other/post-tool-use-helper.js' },
              { type: 'command', command: 'node /other-plugin/hooks/post-tool-use.js' }
            ]
          }
        ]
      }
    };

    const removed = removePluginHooksFromSettings(settings, '/opt/claude-memory-layer/dist');

    expect(removed.hooks?.SessionStart).toEqual([
      {
        matcher: 'keep-and-remove',
        hooks: [{ type: 'command', command: 'node /other/session-start-helper.js' }]
      }
    ]);
    expect(removed.hooks?.PostToolUse).toEqual([
      {
        matcher: 'keep',
        hooks: [
          { type: 'command', command: 'node /other/post-tool-use-helper.js' },
          { type: 'command', command: 'node /other-plugin/hooks/post-tool-use.js' }
        ]
      }
    ]);
  });

  it('checks generated targets without expanding shell syntax in quoted paths', () => {
    const pluginPath = "/tmp/installed with $dollars 'quotes' `ticks` and {glob}*/dist";
    const settings = { hooks: getHooksConfig(pluginPath) };
    const targets: string[] = [];
    const checks = inspectPluginHookTargets(settings, pluginPath, {
      existsImpl: (target) => { targets.push(target); return true; },
      realpathImpl: (target) => target
    });
    expect(checks).toHaveLength(8);
    expect(checks.every((check) => check.status === 'current')).toBe(true);
    expect(targets.every((target) => target.startsWith(`${pluginPath}/hooks/`))).toBe(true);
  });

  it('treats symlink paths pointing at the same hook as current', () => {
    const checks = inspectPluginHookTargets({ hooks: getHooksConfig('/alias/claude-memory-layer/dist') }, '/real/dist', {
      existsImpl: () => true,
      realpathImpl: (target) => target.replace('/alias/claude-memory-layer', '/real')
    });
    expect(checks.every((check) => check.status === 'current')).toBe(true);
  });

  it('does not hide an old duplicate when a current command also exists', () => {
    const settings = { hooks: getHooksConfig('/new/claude-memory-layer/dist') };
    settings.hooks.Stop?.[0].hooks.push({ type: 'command', command: 'node /old/claude-memory-layer/dist/hooks/stop.js' });
    const checks = inspectPluginHookTargets(settings, '/new/claude-memory-layer/dist', {
      existsImpl: () => true,
      realpathImpl: (target) => target
    });
    expect(checks.filter((check) => check.hookName === 'Stop')).toEqual([
      { hookName: 'Stop', status: 'current' },
      { hookName: 'Stop', status: 'different-target' }
    ]);
  });

  it('does not count unrelated hooks with the same file names as CML hooks', () => {
    const settings = { hooks: getHooksConfig('/unrelated-plugin/dist') };
    const before = structuredClone(settings);
    const checks = inspectPluginHookTargets(settings, '/current/claude-memory-layer/dist', {
      existsImpl: () => true,
      realpathImpl: (target) => target
    });
    expect(checks.every((check) => check.status === 'missing')).toBe(true);
    expect(settings).toEqual(before);
  });

  it('does not expand environment variables or execute wrappers while checking targets', () => {
    const settings = { hooks: getHooksConfig('/current/claude-memory-layer/dist') };
    settings.hooks.Stop![0].hooks[0].command = 'node "$PLUGIN/claude-memory-layer/dist/hooks/stop.js"';
    settings.hooks.SessionEnd![0].hooks[0].command += ' && echo extra';
    const checkedTargets: string[] = [];
    const checks = inspectPluginHookTargets(settings, '/current/claude-memory-layer/dist', {
      existsImpl: (target) => { checkedTargets.push(target); return true; },
      realpathImpl: (target) => target
    });
    expect(checks.filter((check) => check.status === 'unverifiable').map((check) => check.hookName))
      .toEqual(['Stop', 'SessionEnd']);
    expect(checkedTargets).toHaveLength(6);
  });

  it('does not declare unquoted glob or brace expansion targets current', () => {
    const pluginPath = '/tmp/claude-memory-layer-{old,new}*/dist';
    const settings = { hooks: getHooksConfig(pluginPath) };
    for (const entries of Object.values(settings.hooks)) {
      for (const entry of entries ?? []) {
        for (const hook of entry.hooks) hook.command = hook.command.replaceAll("'", '');
      }
    }
    const checks = inspectPluginHookTargets(settings, pluginPath, {
      existsImpl: () => { throw new Error('must not inspect a shell expansion'); },
      realpathImpl: (target) => target
    });
    expect(checks.every((check) => check.status === 'unverifiable')).toBe(true);
  });
});

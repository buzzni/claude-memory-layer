import * as fs from 'fs';
import * as path from 'path';

export interface ClaudeHookCommand {
  type: string;
  command: string;
  /** Seconds after which Claude Code ends the hook and goes on without it. */
  timeout?: number;
  /** Claude Code does not wait for the hook to finish. */
  async?: boolean;
}

export interface ClaudeHookEntry {
  matcher: string;
  hooks: ClaudeHookCommand[];
}

export interface ClaudeSettingsHooks {
  UserPromptSubmit?: ClaudeHookEntry[];
  PostToolUse?: ClaudeHookEntry[];
  PostToolUseFailure?: ClaudeHookEntry[];
  SessionStart?: ClaudeHookEntry[];
  Stop?: ClaudeHookEntry[];
  SessionEnd?: ClaudeHookEntry[];
  PreCompact?: ClaudeHookEntry[];
  PreToolUse?: ClaudeHookEntry[];
  [key: string]: ClaudeHookEntry[] | undefined;
}

export interface ClaudeSettingsWithHooks {
  hooks?: ClaudeSettingsHooks;
  [key: string]: unknown;
}

export const REQUIRED_HOOK_FILES = [
  'user-prompt-submit.js',
  'post-tool-use.js',
  'post-tool-use-failure.js',
  'post-tool-use-handler.js',
  'session-start.js',
  'stop.js',
  'session-end.js',
  'session-end-worker.js',
  'session-end-handler.js',
  'pre-compact.js',
  'pre-tool-use.js',
  'pre-tool-use-handler.js'
] as const;

export const PLUGIN_HOOKS = {
  SessionStart: 'session-start.js',
  UserPromptSubmit: 'user-prompt-submit.js',
  PostToolUse: 'post-tool-use.js',
  PostToolUseFailure: 'post-tool-use-failure.js',
  Stop: 'stop.js',
  SessionEnd: 'session-end.js',
  PreCompact: 'pre-compact.js',
  PreToolUse: 'pre-tool-use.js'
} as const;

export type PluginHookName = keyof typeof PLUGIN_HOOKS;

/**
 * Matchers for hooks that only apply to some tools; the rest match everything.
 * Mirrored in .claude-plugin/hooks.json and hook-launcher.cjs (HOOK_MATCHERS).
 */
export const PLUGIN_HOOK_MATCHERS: Partial<Record<PluginHookName, string>> = {
  // The edit tools PRE_TOOL_USE_EDIT_TOOLS lists (src/adapters/claude/hooks/pre-tool-use.ts).
  PreToolUse: 'Write|Edit|MultiEdit|NotebookEdit'
};

/**
 * How Claude Code runs the hooks it should not wait for as it does by default.
 * Mirrored in .claude-plugin/hooks.json.
 *
 * The prompt waits for UserPromptSubmit. The hook stops on its own clock
 * (CLAUDE_MEMORY_PROMPT_BUDGET_MS), but it reads that clock between steps, and
 * one statement waiting on a locked store is a single step. `timeout`
 * (seconds) ends a hook stuck there, and the prompt goes on without memories.
 *
 * The tool hooks store the call and return nothing, so the agent has nothing
 * to wait for.
 */
export const PLUGIN_HOOK_RUN_OPTIONS: Partial<Record<PluginHookName, Pick<ClaudeHookCommand, 'timeout' | 'async'>>> = {
  UserPromptSubmit: { timeout: 10 },
  PostToolUse: { async: true },
  PostToolUseFailure: { async: true }
};

export type ClaudeHookTargetStatus = 'current' | 'missing' | 'missing-target' | 'different-target' | 'unverifiable';

export interface ClaudeHookTargetCheck {
  hookName: PluginHookName;
  status: ClaudeHookTargetStatus;
}

/** Parse literal shell arguments without executing or expanding the command. */
function literalShellWords(command: string): string[] | null {
  const words: string[] = [];
  let word = '';
  let started = false;
  let quote: "'" | '"' | null = null;

  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    if (quote === "'") {
      if (char === "'") quote = null;
      else word += char;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === '$' || char === '`') return null;
      else if (char === '\\' && /[\\"$`]/.test(command[index + 1] ?? '')) word += command[++index];
      else word += char;
      continue;
    }
    if ('\n\r$`;&|<>()*?[]{}'.includes(char)) return null;
    if (/\s/.test(char)) {
      if (started) words.push(word);
      word = '';
      started = false;
    } else if (char === "'" || char === '"') {
      quote = char;
      started = true;
    } else if (char === '\\') {
      if (index + 1 === command.length) return null;
      word += command[++index];
      started = true;
    } else {
      word += char;
      started = true;
    }
  }
  if (quote) return null;
  if (started) words.push(word);
  return words;
}

/** The Node and the hook file of a plain `<node> <file>` command; null for anything else. */
export function parseNodeHookCommand(command: string): { runtime: string; target: string } | null {
  const words = literalShellWords(command);
  if (!words || words.length !== 2 || !/^node(?:\.exe)?$/.test(path.basename(words[0]))) return null;
  // Relative targets depend on the invoking client's cwd, which this check
  // does not know. Wrappers, substitutions and Node flags remain unverified.
  return path.isAbsolute(words[1]) ? { runtime: words[0], target: words[1] } : null;
}

function literalNodeTarget(command: string): string | null {
  return parseNodeHookCommand(command)?.target ?? null;
}

/** Compare registered CML targets to this CLI's installation, without writes. */
export function inspectPluginHookTargets(
  settings: ClaudeSettingsWithHooks,
  pluginPath: string,
  deps: {
    existsImpl?: (filePath: string) => boolean;
    realpathImpl?: (filePath: string) => string;
  } = {}
): ClaudeHookTargetCheck[] {
  const existsImpl = deps.existsImpl ?? fs.existsSync;
  const realpathImpl = deps.realpathImpl ?? fs.realpathSync;
  const canonicalPath = (filePath: string): string => {
    try {
      return realpathImpl(filePath);
    } catch {
      return path.resolve(filePath);
    }
  };

  return (Object.entries(PLUGIN_HOOKS) as Array<[PluginHookName, string]>).flatMap(([hookName, fileName]) => {
    const expectedPath = canonicalPath(path.join(pluginPath, 'hooks', fileName));
    const commands = (settings.hooks?.[hookName] ?? [])
      .flatMap((entry) => entry.hooks ?? [])
      .filter((hook) => {
        if (hook.type !== 'command') return false;
        const target = literalNodeTarget(hook.command);
        return isPluginHookCommand(hook.command, pluginPath)
          || (target !== null && canonicalPath(target) === expectedPath);
      });
    if (commands.length === 0) return [{ hookName, status: 'missing' as const }];

    return commands.map((hook): ClaudeHookTargetCheck => {
      const target = literalNodeTarget(hook.command);
      if (!target) return { hookName, status: 'unverifiable' };
      if (!existsImpl(target)) return { hookName, status: 'missing-target' };
      return { hookName, status: canonicalPath(target) === expectedPath ? 'current' : 'different-target' };
    });
  });
}

export function shellQuotePathForNode(filePath: string): string {
  return `'${filePath.replace(/'/g, `'\\''`)}'`;
}

/** `word` as one shell word: bare when nothing in it needs quoting, single-quoted otherwise. */
export function quoteShellWord(word: string): string {
  return /^[\w.@%+=:,/-]+$/.test(word) ? word : shellQuotePathForNode(word);
}

/**
 * The command a hook is registered with: `<node> '<hook file>'`.
 *
 * `nodePath` is `node` unless the caller names one; `install` names the Node
 * it runs under (hook-node-runtime.ts). The Node stays bare whenever its path
 * allows: plugin launchers already installed read the first word of a
 * settings.json command unquoted, and a command they cannot read makes them
 * run the hook a second time.
 */
export function buildHookCommand(pluginPath: string, fileName: string, nodePath = 'node'): string {
  return `${quoteShellWord(nodePath)} ${shellQuotePathForNode(path.join(pluginPath, 'hooks', fileName))}`;
}

export function getHooksConfig(pluginPath: string, nodePath?: string): ClaudeSettingsHooks {
  const makeHook = (hookName: PluginHookName, fileName: string): ClaudeHookEntry[] => [
    {
      matcher: PLUGIN_HOOK_MATCHERS[hookName] ?? '',
      hooks: [
        {
          type: 'command',
          command: buildHookCommand(pluginPath, fileName, nodePath),
          ...PLUGIN_HOOK_RUN_OPTIONS[hookName]
        }
      ]
    }
  ];

  return Object.fromEntries(
    (Object.entries(PLUGIN_HOOKS) as Array<[PluginHookName, string]>)
      .map(([hookName, fileName]) => [hookName, makeHook(hookName, fileName)])
  ) as ClaudeSettingsHooks;
}

export function isPluginHookCommand(command: string | undefined, pluginPath?: string): boolean {
  if (!command) return false;
  const normalized = command.replace(/\\/g, '/');
  const normalizedPluginPath = pluginPath?.replace(/\\/g, '/').replace(/\/$/, '');

  return REQUIRED_HOOK_FILES.some((fileName) => {
    if (normalizedPluginPath && normalized.includes(`${normalizedPluginPath}/hooks/${fileName}`)) {
      return true;
    }
    return normalized.includes('claude-memory-layer') && normalized.includes(`/hooks/${fileName}`);
  });
}

/**
 * Name in .claude-plugin/plugin.json. Claude Code reserves names starting
 * with "claude-", so the plugin cannot be called after the package.
 */
export const CLAUDE_PLUGIN_NAME = 'memory-layer';

/**
 * `<plugin>@<marketplace>` ids that settings.json enables under this plugin's
 * name. Another marketplace can list a different plugin with the same name,
 * so an id alone does not prove the plugin is this one.
 */
export function enabledPluginIds(settings: ClaudeSettingsWithHooks): string[] {
  const enabled = settings.enabledPlugins;
  if (!enabled || typeof enabled !== 'object') return [];
  return Object.entries(enabled as Record<string, unknown>)
    .filter(([id, value]) => value === true && id.startsWith(`${CLAUDE_PLUGIN_NAME}@`))
    .map(([id]) => id);
}

/** Whether settings.json holds any hook that `install` writes. */
export function hasPluginHooksInSettings(settings: ClaudeSettingsWithHooks, pluginPath?: string): boolean {
  return (Object.keys(PLUGIN_HOOKS) as PluginHookName[]).some((hookName) => (settings.hooks?.[hookName] ?? [])
    .some((entry) => (entry.hooks ?? []).some((hook) => isPluginHookCommand(hook.command, pluginPath))));
}

/** Every command settings.json registers for one of this package's hooks. */
export function pluginHookCommands(settings: ClaudeSettingsWithHooks, pluginPath?: string): string[] {
  return (Object.keys(PLUGIN_HOOKS) as PluginHookName[]).flatMap((hookName) => (settings.hooks?.[hookName] ?? [])
    .flatMap((entry) => entry.hooks ?? [])
    .filter((hook) => hook.type === 'command' && isPluginHookCommand(hook.command, pluginPath))
    .map((hook) => hook.command));
}

export function hasHook(
  settings: ClaudeSettingsWithHooks,
  hookName: PluginHookName,
  commandFragment: string
): boolean {
  const hookEntries = settings.hooks?.[hookName];
  if (!hookEntries) return false;
  return hookEntries.some((entry) => entry.hooks?.some((hook) => hook.command?.includes(commandFragment)));
}

export function removePluginHooksFromSettings<T extends ClaudeSettingsWithHooks>(settings: T, pluginPath?: string): T {
  const next = { ...settings };
  if (!settings.hooks) return next;

  const hooks: ClaudeSettingsHooks = { ...settings.hooks };

  for (const hookName of Object.keys(PLUGIN_HOOKS) as PluginHookName[]) {
    const entries = hooks[hookName] ?? [];
    const cleanedEntries = entries
      .map((entry) => ({
        ...entry,
        hooks: (entry.hooks ?? []).filter((hook) => !isPluginHookCommand(hook.command, pluginPath))
      }))
      .filter((entry) => entry.hooks.length > 0);

    if (cleanedEntries.length > 0) {
      hooks[hookName] = cleanedEntries;
    } else {
      delete hooks[hookName];
    }
  }

  if (Object.keys(hooks).length > 0) {
    next.hooks = hooks;
  } else {
    delete next.hooks;
  }

  return next;
}

export function mergePluginHooksIntoSettings<T extends ClaudeSettingsWithHooks>(
  settings: T,
  pluginPath: string,
  nodePath?: string
): T {
  const cleaned = removePluginHooksFromSettings(settings, pluginPath);
  const next = { ...cleaned, hooks: { ...(cleaned.hooks ?? {}) } };
  const pluginHooks = getHooksConfig(pluginPath, nodePath);

  for (const hookName of Object.keys(PLUGIN_HOOKS) as PluginHookName[]) {
    next.hooks[hookName] = [
      ...(next.hooks[hookName] ?? []),
      ...(pluginHooks[hookName] ?? [])
    ];
  }

  return next;
}

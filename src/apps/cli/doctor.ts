/**
 * `claude-memory-layer doctor` — aggregate environment diagnostics.
 *
 * Every check here maps to an incident this project has actually hit:
 * embedding backend postinstall silently landing in the wrong npm layout,
 * an old nvm-managed Node version shadowing the current one on PATH so MCP
 * spawns the wrong binary, and empty project stores appearing because a
 * store-path check ran before the store existed. `status` reports plugin
 * installation state; `doctor` reports whether the runtime environment
 * around it is sound. Each check is a pure function over injected
 * dependencies so it can be unit tested without touching the real
 * filesystem, PATH, or Node process.
 */

import { createSQLiteDatabase } from '../../core/sqlite-wrapper.js';
import type { CodexHostIngestStatus } from '../../services/codex-host-ingest.js';
import { readLessonHostStatus, STORE_FAILURES } from '../../services/host-store.js';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import { createRequire as createNodeRequire } from 'node:module';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';

import {
  CLAUDE_PLUGIN_NAME,
  enabledPluginIds,
  hasHook,
  hasPluginHooksInSettings,
  inspectPluginHookTargets,
  PLUGIN_HOOKS,
  quoteShellWord,
  REQUIRED_HOOK_FILES,
  shellQuotePathForNode,
  type ClaudeSettingsWithHooks,
  type PluginHookName
} from './claude-settings-hooks.js';
import type { McpClientConfigRead, RegisteredMcpServer } from './mcp-client-config.js';
import type { CapturePolicy } from '../../adapters/claude/hooks/capture-policy.js';
import type { MemoryOperationsConfig } from '../../core/types.js';
import type { PendingSessionEndJob } from '../../adapters/claude/hooks/session-end-pending.js';
import { MAX_CLI_TIMEOUT_MS, buildCliProviderEnv, type CliProviderName } from '../../adapters/llm/cli-provider.js';
import { getSummaryProviderName, isLlmSummaryEnabled } from '../../adapters/llm/session-summary-llm.js';
import {
  getProviderCircuitStatePath,
  readProviderCircuitStates,
  resolveProviderCircuitConfig,
  type ProviderCircuitState
} from '../../adapters/llm/provider-circuit-breaker.js';
import { listPendingSummaries } from '../../adapters/llm/summary-pending.js';
import { defaultRuntimeTelemetryDir, readRuntimeResourceSnapshots } from '../../core/runtime-resource-telemetry.js';

export type DoctorStatus = 'pass' | 'warn' | 'fail';

export interface DoctorCheckResult {
  name: string;
  status: DoctorStatus;
  detail: string;
  fix?: string;
}

/**
 * Fallback only — the caller passes the live `engines.node` range read from
 * the shipped package.json, so a bumped engine floor is enforced without
 * anyone remembering to update a constant here.
 */
const FALLBACK_NODE_RANGE = '>=20.19.0';

function parseNodeVersion(version: string): { major: number; minor: number } | null {
  const match = /^v?(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]) };
}

function parseMinimumFromRange(range: string): { major: number; minor: number } | null {
  const match = />=\s*v?(\d+)\.(\d+)/.exec(range);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]) };
}

export function checkNodeVersion(
  nodeVersion: string = process.version,
  requiredRange: string = FALLBACK_NODE_RANGE
): DoctorCheckResult {
  const minimum = parseMinimumFromRange(requiredRange) ?? parseMinimumFromRange(FALLBACK_NODE_RANGE)!;
  const parsed = parseNodeVersion(nodeVersion);
  const required = `${minimum.major}.${minimum.minor}.0`;
  if (!parsed) {
    return {
      name: 'node',
      status: 'fail',
      detail: `Could not parse Node version from "${nodeVersion}"`,
      fix: `Install Node ${required} or newer.`
    };
  }
  const meetsMinimum = parsed.major > minimum.major
    || (parsed.major === minimum.major && parsed.minor >= minimum.minor);
  if (!meetsMinimum) {
    return {
      name: 'node',
      status: 'fail',
      detail: `${nodeVersion} is below the required ${required}`,
      fix: `Upgrade Node: nvm install ${minimum.major} && nvm use ${minimum.major}`
    };
  }
  return { name: 'node', status: 'pass', detail: nodeVersion };
}

export function checkPluginFiles(
  pluginPath: string,
  existsImpl: (p: string) => boolean = fs.existsSync
): DoctorCheckResult {
  const missing = REQUIRED_HOOK_FILES.filter((file) => !existsImpl(path.join(pluginPath, 'hooks', file)));
  if (missing.length > 0) {
    return {
      name: 'plugin-files',
      status: 'fail',
      detail: `Missing hook file(s) under ${pluginPath}/hooks: ${missing.join(', ')}`,
      fix: 'Reinstall: npm install -g claude-memory-layer@latest'
    };
  }
  return { name: 'plugin-files', status: 'pass', detail: pluginPath };
}

/** Imports `file` in a separate Node process; the error message when it throws, else null. */
function importInChildProcess(file: string): string | null {
  const result = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    'try { await import(process.argv[1]); } catch (error) { console.error(error?.message ?? String(error)); process.exit(1); }',
    pathToFileURL(file).href
  ], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'ignore', 'pipe'] });
  if (result.error) return result.error.message;
  if (result.status === 0) return null;
  return result.stderr.trim().split('\n')[0] || `exited with status ${result.status}`;
}

/**
 * The session-end worker acknowledges its job once session-end-handler.js
 * exists and imports it afterwards, so a handler that exists but fails to
 * import loses the session's end processing (it is kept for a retry, see
 * checkSessionEndPendingJobs). Only this file is imported: it is a library,
 * while the other hook files run their hook (and read stdin) when imported.
 * It runs in a child process so another install's modules never load here.
 * A pass is only that: better-sqlite3 loads its binding when a database is
 * opened, and the check uses this Node and pluginPath, not the node and
 * target the registered SessionEnd hook runs (the hooks check flags a
 * different target).
 */
export function checkSessionEndHandlerLoads(
  pluginPath: string,
  deps: HandlerImportDeps = {}
): DoctorCheckResult {
  return checkHandlerImports('session-end-handler', 'sessions are not ended', pluginPath, deps);
}

/**
 * PostToolUse and PostToolUseFailure decide whether to store a call before
 * importing post-tool-use-handler.js, so an install whose handler fails to
 * import still runs the hooks and drops every call they would have stored.
 * Like session-end-handler.js it is a library, safe to import here.
 */
export function checkPostToolUseHandlerLoads(
  pluginPath: string,
  deps: HandlerImportDeps = {}
): DoctorCheckResult {
  return checkHandlerImports('post-tool-use-handler', 'tool calls are not stored', pluginPath, deps);
}

interface HandlerImportDeps {
  existsImpl?: (p: string) => boolean;
  importImpl?: (file: string) => string | null;
}

function checkHandlerImports(
  name: string,
  consequence: string,
  pluginPath: string,
  deps: HandlerImportDeps
): DoctorCheckResult {
  const handler = path.join(pluginPath, 'hooks', `${name}.js`);
  if (!(deps.existsImpl ?? fs.existsSync)(handler)) {
    return { name, status: 'warn', detail: `${handler} not found; see plugin-files` };
  }
  const error = (deps.importImpl ?? importInChildProcess)(handler);
  if (error) {
    return {
      name,
      status: 'fail',
      detail: `${handler} fails to load, so ${consequence}: ${error}`,
      fix: 'Reinstall: npm install -g claude-memory-layer@latest'
    };
  }
  return {
    name,
    status: 'pass',
    detail: 'module imports; native bindings are checked at first use'
  };
}

function firstLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split('\n')[0];
}

/**
 * A message on one bounded line. Node spreads a native module's load error
 * over five lines and the first is only the module's path, which can be long.
 */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 500);
}

/**
 * better-sqlite3 loads its native binding at the first open, not on import,
 * so a binding built for another Node or never built passes every import
 * check. The hooks then fail open on every event: no error, no capture.
 */
export function checkSqliteBinding(
  openImpl: () => void = () => createSQLiteDatabase(':memory:', { walMode: false }).close()
): DoctorCheckResult {
  try {
    openImpl();
  } catch (error) {
    return {
      name: 'sqlite',
      status: 'fail',
      detail: `better-sqlite3 cannot open a database with this Node, so nothing is captured or recalled: ${oneLine(error instanceof Error ? error.message : String(error))}`,
      fix: 'Reinstall with the Node the hooks run (needed after a Node major upgrade): npm install -g claude-memory-layer@latest'
    };
  }
  return { name: 'sqlite', status: 'pass', detail: 'better-sqlite3 opens a database' };
}

/**
 * LanceDB ships its native code as an optional per-platform package, which
 * an install can skip (--omit=optional, an unsupported platform). Only the
 * semantic lane needs it; nothing else reports that it is gone.
 */
export async function checkVectorStoreModule(
  importImpl: () => Promise<unknown> = () => import('@lancedb/lancedb')
): Promise<DoctorCheckResult> {
  try {
    await importImpl();
  } catch (error) {
    return {
      name: 'vector-store',
      status: 'fail',
      detail: `LanceDB does not load, so semantic search is off; capture and keyword recall still work: ${firstLine(error)}`,
      fix: 'Reinstall without --omit=optional: npm install -g claude-memory-layer@latest'
    };
  }
  return { name: 'vector-store', status: 'pass', detail: 'LanceDB loads' };
}

export function checkSessionEndPendingJobs(pending: PendingSessionEndJob[]): DoctorCheckResult {
  if (pending.length === 0) {
    return { name: 'session-end-jobs', status: 'pass', detail: 'no session-end work waiting for a retry' };
  }
  const byFailure = [...pending].sort((a, b) => a.failedAt.localeCompare(b.failedAt));
  return {
    name: 'session-end-jobs',
    status: 'warn',
    detail: `${pending.length} session(s) not ended because the session-end work failed to load `
      + `(oldest ${byFailure[0].failedAt}); last error: ${byFailure[byFailure.length - 1].lastError}`,
    fix: 'Fix the install (see session-end-handler); kept jobs are retried at the next session end. '
      + 'History: ~/.claude-code/memory/session-end-diagnostics.jsonl'
  };
}

export type EnabledPlugin =
  /** `target` is the hook file the plugin's launcher runs; null when it finds no package. */
  | { id: string; status: 'verified'; target: string | null }
  | { id: string; status: 'unverified'; reason: string };

export interface EnabledPluginDeps {
  pluginsDir?: string;
  existsImpl?: (p: string) => boolean;
  readFileImpl?: (p: string) => string;
  resolveTargetImpl?: (installPath: string) => string | null;
}

/** Asks the installed launcher itself, so doctor resolves the package exactly as the hooks do. */
function resolveInstalledLauncherTarget(installPath: string): string | null {
  const launcher = createNodeRequire(import.meta.url)(path.join(installPath, '.claude-plugin', 'hook-launcher.cjs')) as {
    resolveHookTarget: (hookFile: string, options: { pluginRoot: string; pathEnv?: string }) => string | null;
  };
  return launcher.resolveHookTarget('session-start', { pluginRoot: installPath, pathEnv: process.env.PATH });
}

/**
 * This repository's plugin as Claude Code installed it. An enabled
 * `memory-layer@<marketplace>` counts only when its install directory holds
 * this plugin's launcher; a same-named plugin from elsewhere is ignored.
 */
export function inspectEnabledPlugin(settings: ClaudeSettingsWithHooks, deps: EnabledPluginDeps = {}): EnabledPlugin | null {
  const pluginsDir = deps.pluginsDir ?? path.join(os.homedir(), '.claude', 'plugins');
  const existsImpl = deps.existsImpl ?? fs.existsSync;
  const readFileImpl = deps.readFileImpl ?? ((p: string) => fs.readFileSync(p, 'utf-8'));
  const resolveTargetImpl = deps.resolveTargetImpl ?? resolveInstalledLauncherTarget;

  let installed: Record<string, Array<{ installPath?: string }>> = {};
  try {
    installed = (JSON.parse(readFileImpl(path.join(pluginsDir, 'installed_plugins.json'))) as { plugins?: typeof installed }).plugins ?? {};
  } catch {
    // no record of any install; every enabled id is unverified below
  }

  let unverified: EnabledPlugin | null = null;
  for (const id of enabledPluginIds(settings)) {
    const installPath = installed[id]?.find((record) => typeof record.installPath === 'string')?.installPath;
    if (!installPath) {
      unverified ??= { id, status: 'unverified', reason: `not listed in ${path.join(pluginsDir, 'installed_plugins.json')}` };
      continue;
    }
    if (!existsImpl(installPath)) {
      unverified ??= { id, status: 'unverified', reason: `install directory ${installPath} is missing` };
      continue;
    }
    let name: unknown;
    try {
      name = (JSON.parse(readFileImpl(path.join(installPath, '.claude-plugin', 'plugin.json'))) as { name?: unknown }).name;
    } catch {
      name = undefined;
    }
    if (name !== CLAUDE_PLUGIN_NAME || !existsImpl(path.join(installPath, '.claude-plugin', 'hook-launcher.cjs'))) continue;
    try {
      return { id, status: 'verified', target: resolveTargetImpl(installPath) };
    } catch (error) {
      unverified ??= { id, status: 'unverified', reason: `its hook launcher failed to load: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  return unverified;
}

/**
 * Hooks come from settings.json (`claude-memory-layer install`), from the
 * Claude Code plugin, or — wrongly — from both, which injects context twice
 * per event (the store already drops the repeated capture). The plugin's
 * launcher skips only events whose settings.json hook it can match exactly,
 * so anything else, such as a custom `install --path`, still runs twice.
 */
export function checkHooksInstalled(
  settings: ClaudeSettingsWithHooks,
  pluginPath?: string,
  deps: Parameters<typeof inspectPluginHookTargets>[2] = {},
  plugin: EnabledPlugin | null = null
): DoctorCheckResult {
  if (!plugin) return checkSettingsHooks(settings, pluginPath, deps);

  const realpathImpl = deps.realpathImpl ?? fs.realpathSync;
  const canonicalPath = (filePath: string): string => {
    try {
      return realpathImpl(filePath);
    } catch {
      return path.resolve(filePath);
    }
  };
  const details: string[] = [];
  const fixes: string[] = [];
  let status: DoctorCheckResult['status'] = 'pass';

  if (hasPluginHooksInSettings(settings, pluginPath)) {
    const settingsCheck = checkSettingsHooks(settings, pluginPath, deps);
    status = settingsCheck.status === 'fail' ? 'fail' : 'warn';
    details.push(`Hooks registered twice: in Claude settings (claude-memory-layer install) and by plugin ${plugin.id}`);
    if (settingsCheck.status !== 'pass') details.push(settingsCheck.detail);
    fixes.push(`Keep one: claude-memory-layer uninstall (plugin only), or claude plugin uninstall ${plugin.id} (settings only)`);
  }

  const warn = (detail: string, fix: string) => {
    if (status === 'pass') status = 'warn';
    details.push(detail);
    fixes.push(fix);
  };
  if (plugin.status === 'unverified') {
    warn(`Claude Code plugin ${plugin.id} is enabled but its installation could not be verified: ${plugin.reason}`,
      `claude plugin install ${plugin.id} (or disable it)`);
  } else if (!plugin.target) {
    warn(`Claude Code plugin ${plugin.id} finds no claude-memory-layer package on PATH, so its hooks do nothing`,
      'npm install -g claude-memory-layer');
  } else if (pluginPath && !canonicalPath(plugin.target).startsWith(canonicalPath(pluginPath) + path.sep)) {
    warn(`Claude Code plugin ${plugin.id} runs ${plugin.target}, not the active CLI installation`,
      'Remove the stale install, or reorder PATH so the intended one wins');
  }

  if (status === 'pass') {
    return { name: 'hooks', status, detail: `hooks provided by Claude Code plugin ${plugin.id}` };
  }
  return { name: 'hooks', status, detail: details.join('. '), fix: fixes.join('; ') };
}

function checkSettingsHooks(
  settings: ClaudeSettingsWithHooks,
  pluginPath: string | undefined,
  deps: Parameters<typeof inspectPluginHookTargets>[2]
): DoctorCheckResult {
  if (pluginPath) {
    const targets = inspectPluginHookTargets(settings, pluginPath, deps);
    const names = (status: typeof targets[number]['status']): string => Array.from(new Set(
      targets.filter((target) => target.status === status).map((target) => target.hookName)
    )).join(', ');
    const missing = names('missing');
    const missingTargets = names('missing-target');
    const differentTargets = names('different-target');
    const unverifiable = names('unverifiable');
    const details = [
      missing && `Not installed in Claude settings: ${missing}`,
      missingTargets && `Registered hook files do not exist: ${missingTargets}`,
      differentTargets && `Hook targets differ from the active CLI installation: ${differentTargets}`,
      unverifiable && `Could not verify hook targets: ${unverifiable}`
    ].filter(Boolean);
    if (details.length > 0) {
      return {
        name: 'hooks',
        status: missing || missingTargets ? 'fail' : 'warn',
        detail: details.join('. '),
        fix: 'claude-memory-layer install (or verify an intentional custom plugin path)'
      };
    }
    return { name: 'hooks', status: 'pass', detail: 'all hooks target the active CLI installation' };
  }
  // Derived from PLUGIN_HOOKS — the map `install` writes from — so a hook
  // added there is automatically checked here instead of doctor reporting
  // "all hooks installed" while the new one is missing. The file name is a
  // valid hasHook fragment (commands embed it).
  const missing = (Object.entries(PLUGIN_HOOKS) as Array<[PluginHookName, string]>)
    .filter(([hookName, fileName]) => !hasHook(settings, hookName, fileName))
    .map(([hookName]) => hookName);

  if (missing.length > 0) {
    return {
      name: 'hooks',
      status: 'fail',
      detail: `Not installed in Claude settings: ${missing.join(', ')}`,
      fix: 'claude-memory-layer install'
    };
  }
  return { name: 'hooks', status: 'pass', detail: 'all hooks installed' };
}

export type SummaryAuthProbe =
  | { state: 'logged-in' }
  | { state: 'logged-out' }
  | { state: 'unknown'; reason: string };

export interface SummaryDaemonFacts {
  provider: string | null;
  model: string | null;
  stored: number;
  empty: number;
  failures: number;
  /** Calls the open provider circuit skipped; absent in snapshots that predate the breaker. */
  skipped?: number;
  lastFailureCode: string | null;
}

export interface SummaryProviderFacts {
  enabled: boolean;
  /** Raw CLAUDE_MEMORY_SUMMARY_MODE, shown when summaries are disabled. */
  mode: string | undefined;
  /** Provider summaries actually use: the running daemon's when it reports one, else the shell env's. */
  provider: CliProviderName;
  /** Provider the shell env doctor runs in resolves to; settings.json env reaches hook-spawned daemons but not this shell. */
  envProvider: CliProviderName;
  binaryFound: boolean;
  auth: SummaryAuthProbe;
  /** One entry per running semantic daemon; null when its snapshot has no summary counters. */
  daemons: Array<SummaryDaemonFacts | null>;
}

/**
 * LLM summaries run in a detached daemon and swallow provider errors, so a
 * logged-out CLI would otherwise stop all summaries without any visible sign.
 */
export function checkSummaryProvider(facts: SummaryProviderFacts): DoctorCheckResult {
  const name = 'summary-provider';
  if (!facts.enabled) {
    return { name, status: 'pass', detail: `disabled (CLAUDE_MEMORY_SUMMARY_MODE=${facts.mode})` };
  }
  const alternative: CliProviderName = facts.provider === 'claude' ? 'codex' : 'claude';
  if (!facts.binaryFound) {
    return {
      name,
      status: 'fail',
      detail: `${facts.provider} CLI was not found on PATH; session summaries cannot be generated`,
      fix: `Install the ${facts.provider} CLI or set CLAUDE_MEMORY_SUMMARY_PROVIDER=${alternative}`
    };
  }

  const warnings: string[] = [];
  if (facts.auth.state === 'logged-out') {
    warnings.push(
      `${facts.provider} CLI is not logged in; summaries will fail silently. Log in or set CLAUDE_MEMORY_SUMMARY_PROVIDER=${alternative}`
    );
  } else if (facts.auth.state === 'unknown') {
    warnings.push(`could not check ${facts.provider} CLI login: ${facts.auth.reason}`);
  }
  for (const daemon of facts.daemons) {
    if (!daemon) continue;
    if (daemon.failures > 0 && daemon.stored === 0) {
      warnings.push(
        `daemon summary attempts all failed (stored=${daemon.stored} empty=${daemon.empty} failures=${daemon.failures}`
          + `${daemon.skipped ? ` skipped=${daemon.skipped}` : ''}, last error: ${daemon.lastFailureCode ?? 'unknown'})`
      );
    }
  }
  if (warnings.length > 0) return { name, status: 'warn', detail: warnings.join(' | ') };

  const reporting = facts.daemons.find((daemon): daemon is SummaryDaemonFacts => daemon !== null);
  if (reporting) {
    return {
      name,
      status: 'pass',
      detail: `provider=${reporting.provider} model=${reporting.model} stored=${reporting.stored} empty=${reporting.empty} failures=${reporting.failures}`
        + (reporting.skipped ? ` skipped=${reporting.skipped}` : '')
        + (reporting.provider && reporting.provider !== facts.envProvider ? ` (shell env would start ${facts.envProvider})` : '')
    };
  }
  return {
    name,
    status: 'pass',
    detail: facts.daemons.length === 0 ? 'no running daemon snapshot' : 'no summary counters yet'
  };
}

const SUMMARY_AUTH_PROBE_TIMEOUT_MS = 10_000;

interface SummaryProbeResult {
  status: number | null;
  stdout: string;
  error?: string;
}

export interface SummaryProviderFactsDeps {
  env?: NodeJS.ProcessEnv;
  findBinary?: (command: string, envPath: string) => boolean;
  runProbe?: (command: string, args: string[], env: NodeJS.ProcessEnv) => SummaryProbeResult;
  readDaemons?: () => Array<SummaryDaemonFacts | null>;
}

function binaryOnPath(command: string, envPath: string): boolean {
  const extensions = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of envPath.split(path.delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      try {
        fs.accessSync(path.join(dir, `${command}${extension}`), fs.constants.X_OK);
        return true;
      } catch {
        // Not in this directory.
      }
    }
  }
  return false;
}

function runSummaryAuthProbe(command: string, args: string[], env: NodeJS.ProcessEnv): SummaryProbeResult {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    env,
    timeout: SUMMARY_AUTH_PROBE_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'ignore']
  });
  return { status: result.status, stdout: result.stdout ?? '', error: result.error?.message };
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readRunningSummaryDaemons(): Array<SummaryDaemonFacts | null> {
  return readRuntimeResourceSnapshots(defaultRuntimeTelemetryDir())
    .filter((snapshot) =>
      snapshot.client === 'semantic-daemon' && snapshot.processState === 'running' && processIsAlive(snapshot.pid))
    .map((snapshot) => snapshot.summary
      ? {
          provider: snapshot.summary.provider,
          model: snapshot.summary.model,
          stored: snapshot.summary.stored,
          empty: snapshot.summary.empty,
          failures: snapshot.summary.failures,
          skipped: snapshot.summary.skipped,
          lastFailureCode: snapshot.summary.lastFailure?.code ?? null
        }
      : null);
}

function probeSummaryAuth(
  provider: CliProviderName,
  env: NodeJS.ProcessEnv,
  runProbe: NonNullable<SummaryProviderFactsDeps['runProbe']>
): SummaryAuthProbe {
  // No model call: both subcommands only read the local credential state.
  const args = provider === 'claude' ? ['auth', 'status'] : ['login', 'status'];
  const result = runProbe(provider, args, buildCliProviderEnv(env));
  if (result.error) return { state: 'unknown', reason: result.error };
  if (provider === 'codex') {
    return result.status === 0 ? { state: 'logged-in' } : { state: 'logged-out' };
  }
  try {
    const parsed = JSON.parse(result.stdout) as { loggedIn?: unknown };
    if (typeof parsed.loggedIn === 'boolean') {
      return parsed.loggedIn ? { state: 'logged-in' } : { state: 'logged-out' };
    }
  } catch {
    // Fall through to the unknown result below.
  }
  return { state: 'unknown', reason: 'claude auth status did not return JSON with loggedIn' };
}

export function gatherSummaryProviderFacts(deps: SummaryProviderFactsDeps = {}): SummaryProviderFacts {
  const env = deps.env ?? process.env;
  const envProvider = getSummaryProviderName(env);
  const enabled = isLlmSummaryEnabled(env);
  const facts: SummaryProviderFacts = {
    enabled,
    mode: env.CLAUDE_MEMORY_SUMMARY_MODE,
    provider: envProvider,
    envProvider,
    binaryFound: false,
    auth: { state: 'unknown', reason: 'not checked' },
    daemons: []
  };
  if (!enabled) return facts;

  facts.daemons = (deps.readDaemons ?? readRunningSummaryDaemons)();
  const daemonProvider = facts.daemons.find((daemon) => daemon?.provider)?.provider;
  if (daemonProvider === 'claude' || daemonProvider === 'codex') facts.provider = daemonProvider;
  facts.binaryFound = (deps.findBinary ?? binaryOnPath)(facts.provider, env.PATH ?? '');
  if (facts.binaryFound) {
    facts.auth = probeSummaryAuth(facts.provider, env, deps.runProbe ?? runSummaryAuthProbe);
  }
  return facts;
}

export interface ProviderBreakerFacts {
  /** This shell's setting; hook-spawned daemons read theirs from settings.json env. */
  enabled: boolean;
  states: Record<string, ProviderCircuitState>;
  pendingSummaries: number;
  /** CLI timeout settings above MAX_CLI_TIMEOUT_MS; they run with the cap. */
  clampedTimeouts: Array<{ name: string; configuredMs: number }>;
}

const CLI_TIMEOUT_ENV_KEYS = ['CLAUDE_MEMORY_SUMMARY_TIMEOUT_MS', 'CLAUDE_MEMORY_LESSON_TIMEOUT_MS'] as const;

/** operations.json `capturePolicy`: which hook inputs are counted instead of stored. */
export function checkCapturePolicy(policy: CapturePolicy): DoctorCheckResult {
  const name = 'capture-policy';
  const types = policy.skipSubagentTypes;
  if (types.length === 0) {
    return { name, status: 'pass', detail: 'no extra exclusion by the capture policy (operations.json capturePolicy not set)' };
  }
  const which = types.includes('*')
    ? 'any subagent or in-process teammate'
    : `subagents or in-process teammates of type ${types.join(', ')}`;
  return { name, status: 'pass', detail: `tool calls inside ${which} are not stored; memory-audit counts them` };
}

/** operations.json `retention.toolOutput`: whether old tool output may be trimmed, and from what age. */
export function checkToolOutputRetention(
  policy: MemoryOperationsConfig['retention']['toolOutput'],
  now: Date = new Date()
): DoctorCheckResult {
  const name = 'tool-output-retention';
  if (!policy.enabled) {
    return { name, status: 'pass', detail: 'off: tool output is kept in full (operations.json retention.toolOutput not enabled)' };
  }
  const cutoff = new Date(now.getTime() - policy.olderThanDays * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return {
    name,
    status: 'pass',
    detail: `on: tool output older than ${policy.olderThanDays} days (before ${cutoff}) is trimmed to its head and tail `
      + 'when you run `retention trim-tool-output --apply`; nothing trims it automatically'
  };
}

/**
 * An open breaker skips every summary and lesson extraction without an error
 * anyone sees, so doctor names it, why it opened, and when it probes next.
 */
export function checkProviderBreaker(facts: ProviderBreakerFacts): DoctorCheckResult {
  const name = 'llm-provider-breaker';
  const kept = facts.pendingSummaries === 0
    ? ''
    : `; ${facts.pendingSummaries} skipped session ${facts.pendingSummaries === 1 ? 'summary' : 'summaries'} kept for after recovery`;
  const clamped = facts.clampedTimeouts
    .map(({ name: key, configuredMs }) =>
      `; ${key}=${configuredMs} is above the ${MAX_CLI_TIMEOUT_MS} ms cap, calls run with ${MAX_CLI_TIMEOUT_MS}`)
    .join('');
  const clampFixes = facts.clampedTimeouts.map(({ name: key }) => `Set ${key} to ${MAX_CLI_TIMEOUT_MS} or less`);
  const entries = Object.entries(facts.states);
  const open = entries.filter(([, state]) => state.state === 'open');
  if (open.length > 0) {
    return {
      name,
      status: 'warn',
      detail: open
        .map(([provider, state]) => `${provider} open since ${state.openedAt} (${state.reason}), next probe at ${state.nextProbeAt}`)
        .join(' | ') + kept + clamped,
      fix: [
        ...open.map(([provider, state]) => state.reason === 'provider-auth'
          ? `Log in to the ${provider} CLI; the next probe closes the circuit`
          : `Wait for the ${provider} usage limit to reset; the next probe closes the circuit`),
        ...clampFixes
      ].join(' | ')
    };
  }
  const streaks = entries
    .filter(([, state]) => state.consecutiveFailures > 0)
    .map(([provider, state]) => `${provider}: ${state.consecutiveFailures} consecutive ${state.reason} failures`);
  const detail = facts.enabled
    ? `closed${streaks.length > 0 ? ` (${streaks.join(', ')})` : ''}${kept}${clamped}`
    : `disabled in this shell (CLAUDE_MEMORY_LLM_BREAKER=off)${kept}${clamped}`;
  return clampFixes.length > 0
    ? { name, status: 'warn', detail, fix: clampFixes.join(' | ') }
    : { name, status: 'pass', detail };
}

export function gatherProviderBreakerFacts(
  deps: { env?: NodeJS.ProcessEnv; homeDir?: string; now?: () => number } = {}
): ProviderBreakerFacts {
  const env = deps.env ?? process.env;
  return {
    enabled: resolveProviderCircuitConfig(env).enabled,
    states: readProviderCircuitStates(getProviderCircuitStatePath(deps.homeDir)),
    pendingSummaries: listPendingSummaries({ homeDir: deps.homeDir, now: deps.now }).length,
    clampedTimeouts: CLI_TIMEOUT_ENV_KEYS
      .map((key) => ({ name: key, configuredMs: Number(env[key]) }))
      .filter(({ configuredMs }) => Number.isFinite(configuredMs) && configuredMs > MAX_CLI_TIMEOUT_MS)
  };
}

/**
 * The exports doctor uses from scripts/postinstall-embedding-backend.cjs.
 * Only the healthcheck is required; `doctor --fix` declines when the rest
 * are missing rather than guessing at an older script's behaviour.
 */
export interface EmbeddingBackendScript {
  isEmbeddingBackendAvailable: (rootDir: string) => boolean;
  runPostinstall?: (options: { rootDir?: string; env?: NodeJS.ProcessEnv }) => { attempted: boolean; success?: boolean };
  getManagedBackendDir?: (rootDir: string) => string;
  isSkipRequested?: (env: NodeJS.ProcessEnv) => boolean;
  createRepairEnv?: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
  createNpmInvocation?: (options: {
    args: string[];
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    existsSyncImpl?: (filePath: string) => boolean;
  }) => { command: string; args: string[]; shell?: true };
}

export function checkEmbeddingBackend(
  packageRoot: string,
  isAvailableImpl: ((rootDir: string) => boolean) | null
): DoctorCheckResult {
  if (!isAvailableImpl) {
    return {
      name: 'embedding-backend',
      status: 'fail',
      detail: 'Could not load the embedding backend healthcheck script',
      fix: 'Reinstall: npm install -g claude-memory-layer@latest'
    };
  }
  const available = isAvailableImpl(packageRoot);
  if (!available) {
    return {
      name: 'embedding-backend',
      status: 'fail',
      detail: 'Required embedding backend is not installed — semantic/vector search will not work',
      fix: 'ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm install -g claude-memory-layer@latest'
    };
  }
  return { name: 'embedding-backend', status: 'pass', detail: 'installed' };
}

interface PathBinaryProbe {
  dir: string;
  resolvedPath: string;
}

/**
 * Finds every distinct install a binary name resolves to across PATH. A
 * shadowed old install (e.g. an nvm-managed Node version ahead of the active
 * one) makes `which -a` return more than one, and processes launched by
 * different tools (a shell vs. an MCP client) can end up running different
 * binaries silently.
 */
export function findPathInstalls(
  binaryName: string,
  pathEnv: string,
  deps: {
    existsImpl?: (p: string) => boolean;
    realpathImpl?: (p: string) => string;
    pathSeparator?: string;
  } = {}
): PathBinaryProbe[] {
  // PATH lookup skips directories and non-executable leftovers from old installs.
  const existsImpl = deps.existsImpl ?? ((candidate: string) => {
    try {
      if (process.platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
  const realpathImpl = deps.realpathImpl ?? fs.realpathSync;
  const pathSeparator = deps.pathSeparator ?? path.delimiter;

  const results: PathBinaryProbe[] = [];
  const seenRealpaths = new Set<string>();

  for (const dir of pathEnv.split(pathSeparator).filter((entry) => entry.length > 0)) {
    const candidate = path.join(dir, binaryName);
    if (!existsImpl(candidate)) continue;
    let resolvedPath: string;
    try {
      resolvedPath = realpathImpl(candidate);
    } catch {
      resolvedPath = candidate;
    }
    if (seenRealpaths.has(resolvedPath)) continue;
    seenRealpaths.add(resolvedPath);
    results.push({ dir, resolvedPath });
  }

  return results;
}

export function checkPathConsistency(
  binaryName: string,
  pathEnv: string,
  deps: Parameters<typeof findPathInstalls>[2] = {}
): DoctorCheckResult {
  const installs = findPathInstalls(binaryName, pathEnv, deps);

  if (installs.length === 0) {
    return {
      name: `path:${binaryName}`,
      status: 'pass',
      detail: `${binaryName} not found on PATH (not run as an installed binary)`
    };
  }
  if (installs.length === 1) {
    return { name: `path:${binaryName}`, status: 'pass', detail: installs[0].resolvedPath };
  }
  return {
    name: `path:${binaryName}`,
    status: 'warn',
    detail: `PATH resolves ${binaryName} to ${installs.length} different installs: `
      + installs.map((install) => install.resolvedPath).join(', '),
    fix: `Remove the stale install, or reorder PATH so the intended one (usually the first entry above) wins. `
      + `An MCP client and your shell can pick different ones silently.`
  };
}

type McpTargetStatus =
  | { kind: 'current' }
  | { kind: 'not-absolute'; target: string }
  | { kind: 'missing-target'; target: string }
  | { kind: 'other-install'; resolvedPath: string; packageRoot?: string; version?: string }
  | { kind: 'node-from-path' }
  | { kind: 'unverifiable' };

/** Nearest ancestor package.json naming this package, e.g. another global install. */
export function findClaudeMemoryPackage(
  filePath: string,
  readFileImpl: (p: string) => string
): { packageRoot: string; version?: string } | undefined {
  let dir = path.dirname(filePath);
  while (true) {
    try {
      const manifest = JSON.parse(readFileImpl(path.join(dir, 'package.json'))) as { name?: string; version?: string };
      if (manifest.name === 'claude-memory-layer') return { packageRoot: dir, version: manifest.version };
    } catch {
      // no manifest here; keep walking up
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function inspectMcpTarget(
  server: RegisteredMcpServer,
  packageRoot: string,
  deps: Required<McpClientCheckDeps>
): McpTargetStatus {
  // `node <script>` runs the script; anything else is the binary itself.
  const runsNode = /^node(?:\.exe)?$/i.test(path.basename(server.command));
  const target = runsNode ? server.args.find((arg) => !arg.startsWith('-')) : server.command;
  if (!target) return { kind: 'unverifiable' };
  if (!path.isAbsolute(target)) return { kind: 'not-absolute', target };
  if (!deps.existsImpl(target)) return { kind: 'missing-target', target };

  const canonicalPath = (filePath: string): string => {
    try {
      return deps.realpathImpl(filePath);
    } catch {
      return path.resolve(filePath);
    }
  };
  const resolvedPath = canonicalPath(target);
  const root = canonicalPath(packageRoot);
  if (!resolvedPath.startsWith(root + path.sep)) {
    return { kind: 'other-install', resolvedPath, ...findClaudeMemoryPackage(resolvedPath, deps.readFileImpl) };
  }
  if (runsNode) {
    // A Node other than the one this package was installed with can fail to
    // load its native modules (better-sqlite3), so the runtime is pinned too.
    if (!path.isAbsolute(server.command)) return { kind: 'node-from-path' };
    if (!deps.existsImpl(server.command)) return { kind: 'missing-target', target: server.command };
  }
  return { kind: 'current' };
}

function mcpClientFix(
  read: McpClientConfigRead,
  server: RegisteredMcpServer,
  expected: { command: string; args: string[] }
): string {
  const name = quoteShellWord(server.name);
  const invocation = [expected.command, ...expected.args].map(shellQuotePathForNode).join(' ');
  if (read.client === 'claude-desktop') {
    // Run this install's CLI (<dist>/cli/index.js next to <dist>/mcp/index.js)
    // rather than whichever `claude-memory-layer` comes first on PATH.
    const cliPath = path.join(path.dirname(path.dirname(expected.args[0])), 'cli', 'index.js');
    const install = `${shellQuotePathForNode(expected.command)} ${shellQuotePathForNode(cliPath)} mcp install`;
    return server.name === 'claude-memory-layer' ? install : `${install} --server-name ${name}`;
  }
  if (read.client === 'codex') {
    return `codex mcp remove ${name} && codex mcp add ${name} -- ${invocation}`;
  }
  const scope = server.scope ?? 'user';
  return `claude mcp remove ${name} -s ${scope} && claude mcp add ${name} -s ${scope} -- ${invocation}`;
}

interface McpClientCheckDeps {
  existsImpl?: (p: string) => boolean;
  realpathImpl?: (p: string) => string;
  readFileImpl?: (p: string) => string;
}

/**
 * `checkPathConsistency` only sees PATH; an MCP client launches whatever its
 * own config names. Resolves each registered command of this server to a
 * real file and compares it against the running CLI's package root, so a
 * config still pinned to an old nvm install (or relying on PATH order) is
 * flagged even when the shell's PATH looks clean. Reads only.
 */
export function checkMcpClientConfig(
  read: McpClientConfigRead,
  packageRoot: string,
  expected: { command: string; args: string[] } | null,
  deps: McpClientCheckDeps = {}
): DoctorCheckResult {
  const resolvedDeps: Required<McpClientCheckDeps> = {
    existsImpl: deps.existsImpl ?? fs.existsSync,
    realpathImpl: deps.realpathImpl ?? fs.realpathSync,
    readFileImpl: deps.readFileImpl ?? ((p) => fs.readFileSync(p, 'utf8'))
  };
  const name = `mcp:${read.client}`;

  if (read.error) {
    return {
      name,
      status: 'warn',
      detail: `Could not read ${read.configPath}: ${read.error}`,
      fix: `Check the syntax of ${read.configPath}.`
    };
  }
  if (read.servers.length === 0) {
    return { name, status: 'pass', detail: `not registered in ${read.configPath}` };
  }

  const currentVersion = findClaudeMemoryPackage(path.join(packageRoot, 'package.json'), resolvedDeps.readFileImpl)?.version;
  const problems: string[] = [];
  const fixes: string[] = [];
  let missing = false;
  for (const server of read.servers) {
    const label = server.scope ? `${server.name} (${server.scope})` : server.name;
    const status = inspectMcpTarget(server, packageRoot, resolvedDeps);
    if (status.kind === 'current') continue;
    if (status.kind === 'not-absolute') {
      problems.push(`${label} uses PATH name "${status.target}", which can resolve to a different install than this CLI`);
    } else if (status.kind === 'node-from-path') {
      problems.push(`${label} runs this install with node from PATH ("${server.command}"), which may not be the Node it was installed with`);
    } else if (status.kind === 'missing-target') {
      missing = true;
      problems.push(`${label} points to ${status.target}, which does not exist`);
    } else if (status.kind === 'other-install') {
      const where = status.packageRoot
        ? `another install (v${status.version ?? '?'} at ${status.packageRoot})`
        : `${status.resolvedPath}, outside this CLI's package`;
      problems.push(`${label} runs ${where}; this CLI is v${currentVersion ?? '?'} at ${packageRoot}`);
    } else {
      problems.push(`${label} runs "${[server.command, ...server.args].join(' ')}", which could not be verified`);
    }
    if (expected) fixes.push(mcpClientFix(read, server, expected));
  }

  if (problems.length === 0) {
    return { name, status: 'pass', detail: `${read.servers.map((server) => server.name).join(', ')} → ${packageRoot}` };
  }
  return {
    name,
    status: missing ? 'fail' : 'warn',
    detail: `${read.configPath}: ${problems.join('; ')}`,
    fix: fixes.length > 0
      ? fixes.join('; ')
      : 'Reinstall: npm install -g claude-memory-layer@latest, then re-register the MCP server'
  };
}

/** `target` itself when it exists, otherwise its nearest existing ancestor. */
export function findNearestExistingPath(
  target: string,
  existsImpl: (p: string) => boolean = fs.existsSync
): string {
  let cursor = target;
  let parent = path.dirname(cursor);
  while (!existsImpl(cursor) && parent !== cursor) {
    cursor = parent;
    parent = path.dirname(cursor);
  }
  return cursor;
}

/**
 * Non-mutating: never creates the project store as a side effect of checking
 * it. Walks up to the nearest existing ancestor and checks that directory is
 * writable, which is what "a store could be created here" actually requires.
 */
export function checkProjectStoreAccess(
  storePath: string,
  deps: {
    existsImpl?: (p: string) => boolean;
    accessImpl?: (p: string, mode: number) => void;
  } = {}
): DoctorCheckResult {
  const accessImpl = deps.accessImpl ?? fs.accessSync;
  const cursor = findNearestExistingPath(storePath, deps.existsImpl);

  try {
    accessImpl(cursor, fs.constants.W_OK);
  } catch {
    return {
      name: 'project-store',
      status: 'fail',
      detail: `${cursor} is not writable`,
      fix: `Check ownership and permissions of ${cursor}.`
    };
  }
  return { name: 'project-store', status: 'pass', detail: storePath };
}

export function formatDoctorReport(checks: DoctorCheckResult[]): string {
  const icon: Record<DoctorStatus, string> = { pass: '✅', warn: '⚠️ ', fail: '❌' };
  const nameWidth = Math.max(...checks.map((check) => check.name.length));
  const lines = ['', 'Claude Memory Layer Doctor', ''];

  for (const check of checks) {
    const pad = ' '.repeat(nameWidth - check.name.length + 1);
    lines.push(`  ${check.name}:${pad}${icon[check.status]}  ${check.detail}`);
    if (check.fix) {
      lines.push(`  ${' '.repeat(nameWidth + 2)}Fix: ${check.fix}`);
    }
  }

  const failed = checks.filter((check) => check.status === 'fail').length;
  const warned = checks.filter((check) => check.status === 'warn').length;
  lines.push('');
  if (failed > 0) {
    lines.push(`  ${failed} check(s) failed. See above for fix suggestions.`);
  } else if (warned > 0) {
    lines.push(`  ${warned} warning(s). Review the suggestions above.`);
  } else {
    lines.push('  All checks passed.');
  }
  lines.push('');

  return lines.join('\n');
}

export function doctorExitCode(checks: DoctorCheckResult[]): number {
  return checks.some((check) => check.status === 'fail') ? 1 : 0;
}

/** Run the shipped entry points in a fresh runtime, without inheriting host credentials or project storage. */
export function checkHostRuntime(executable: string, entry: string): DoctorCheckResult {
  const name = executable === process.execPath ? 'host-current' : 'host-saycode';
  let root: string | undefined;
  try {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cml-host-doctor-')));
    const result = spawnSync(executable, [entry], {
      cwd: root, timeout: 15000, maxBuffer: 4096, encoding: 'utf8',
      env: { HOME: root, USERPROFILE: root, TMPDIR: root, TMP: root, TEMP: root, SystemRoot: process.env.SystemRoot }
    });
    const output = result.stdout?.trim();
    if (result.status === 0 && !result.error && output === 'host-check-ok') {
      return { name, status: 'pass', detail: 'Isolated lesson approval and Codex duplicate prevention passed in a fresh process.' };
    }
    const known = ['lesson', 'codex'].some(stage => [...STORE_FAILURES, 'check_failed'].some(code => output === `${stage}:${code}`));
    const failure = known ? output : (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' ? 'timeout' : 'probe_failed';
    return {
      name, status: 'fail', detail: `Isolated host check failed (${failure}).`,
      fix: failure.endsWith('store_signature')
        ? 'Check the signed runtime and bundled SQLite package. Keep library validation enabled.'
        : 'Check that the installed service bundles and runtime match. Retry in a fresh process.'
    };
  } catch {
    return { name, status: 'fail', detail: 'Cannot start an isolated host check.' };
  } finally {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  }
}

export function checkHostRuntimes(entry: string): DoctorCheckResult[] {
  const checks = [checkHostRuntime(process.execPath, entry)];
  const saycode = '/Applications/Saycode.app/Contents/Resources/node-runtime/node';
  if (process.platform === 'darwin' && process.execPath !== saycode && fs.existsSync(saycode)) {
    checks.push(checkHostRuntime(saycode, entry));
  }
  return checks;
}

export function checkHostIngestion(status: CodexHostIngestStatus | null): DoctorCheckResult {
  const name = 'codex-last-import';
  if (!status) return { name, status: 'warn', detail: 'No valid completed-turn import status for this project.' };
  if (status.status === 'failed') {
    return { name, status: 'fail', detail: `Last import failed at ${status.updatedAt} (${status.reason}).`,
      fix: 'Compare with the fresh process check. A session started before an update can still use the previous build.' };
  }
  return { name, status: 'pass', detail: `Last import at ${status.updatedAt}: ${status.importedPrompts} prompts, ${status.importedResponses} responses, ${status.skippedDuplicates} duplicates skipped.` };
}

/** Launch marker only. A prior store open or a successful isolated probe cannot prove live delivery. */
export function checkSessionLessonOwner(env: NodeJS.ProcessEnv = process.env): DoctorCheckResult | undefined {
  const name = 'session-lessons';
  if (env.HAPPY_LESSON_HOST_DISABLED) {
    return { name, status: 'warn', detail: 'Host lesson handling is disabled for this session.' };
  }
  const owner = env.CLAUDE_MEMORY_LESSON_OWNER;
  if (!owner) return undefined;
  if (owner === 'host') {
    return { name, status: 'pass', detail: 'Session assigned lessons to the host. This does not verify delivery.' };
  }
  if (owner === 'native') {
    return { name, status: 'warn', detail: 'Session selected native lesson handling. Host recall is inactive.',
      fix: 'Check whether Happy CLI can locate the installed CML package, then verify a new session.' };
  }
  return { name, status: 'warn', detail: 'Unrecognized session lesson owner.' };
}

export function checkLessonHost(storage: string): DoctorCheckResult {
  const name = 'lesson-last-open';
  const last = readLessonHostStatus(storage);
  if (!last) return { name, status: 'warn', detail: 'No valid lesson store opening recorded for this project.' };
  if (last.status === 'failed') {
    return { name, status: 'fail', detail: `Last open failed at ${last.updatedAt} (${last.reason}).`,
      fix: 'Compare with the fresh process check. If the host was updated, start a fresh session.' };
  }
  return { name, status: 'pass', detail: `Store opened at ${last.updatedAt}. This does not verify account grants or approval.` };
}

export function safeVersion(value: unknown): string | undefined {
  return typeof value === 'string' && /^\d+\.\d+\.\d+(?:-aplus\.\d+)?$/.test(value) && value.length < 50 ? value : undefined;
}

// A leftover daemon.state.json from another process is not evidence of the
// version serving this command. Only read PIDs, never process arguments.
function hasAncestor(pid: number): boolean {
  const result = spawnSync('/bin/ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8', timeout: 2000 });
  if (result.status !== 0) return false;
  const parents = new Map<number, number>();
  for (const row of result.stdout.trim().split('\n')) {
    const [child, parent] = row.trim().split(/\s+/).map(Number);
    parents.set(child, parent);
  }
  let current = process.ppid;
  while (current > 1 && parents.has(current)) {
    if (current === pid) return true;
    const next = parents.get(current)!;
    parents.delete(current);
    current = next;
  }
  return false;
}

export function checkHostVersions(
  cml: string | undefined,
  resources = '/Applications/Saycode.app/Contents/Resources',
  daemonHome = process.env.HAPPY_LESSON_DAEMON_HOME || process.env.HAPPY_HOME_DIR,
  isAncestor = hasAncestor,
  pathEnv = process.env.PATH ?? ''
): DoctorCheckResult {
  const parts = [`CML ${safeVersion(cml) ?? 'unknown'}`, `Node ${process.versions.node} (${process.arch})`];
  const binary = findPathInstalls('claude-memory-layer', pathEnv)[0];
  const installed = binary && safeVersion(findClaudeMemoryPackage(binary.resolvedPath, file => fs.readFileSync(file, 'utf8'))?.version);
  if (installed) parts.push(`PATH CML ${installed}`);
  const hasApp = fs.existsSync(resources);
  let bundled: string | undefined;
  let active: string | undefined;
  if (hasApp) {
    const plist = spawnSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString',
      path.join(resources, '../Info.plist')], { encoding: 'utf8', timeout: 2000 });
    parts.push(`Saycode ${safeVersion(plist.stdout?.trim()) ?? 'unknown'}`);
    try {
      const file = path.join(resources, 'happy-cli-runtime/node_modules/@buzzni/happy-cli/package.json');
      bundled = safeVersion(JSON.parse(fs.readFileSync(file, 'utf8')).version);
    } catch { /* Missing or invalid package. */ }
    parts.push(`bundled Happy CLI ${bundled ?? 'unknown'}`);
  }
  if (daemonHome && path.isAbsolute(daemonHome)) {
    try {
      const state = JSON.parse(fs.readFileSync(path.join(daemonHome, 'daemon.state.json'), 'utf8'));
      if (Number.isSafeInteger(state.pid) && state.pid > 1 && isAncestor(state.pid)) {
        active = safeVersion(state.startedWithCliVersion);
      }
    } catch { /* No verified parent daemon. */ }
  }
  parts.push(`parent Happy CLI ${active ?? 'unverified'}`);
  const mismatch = bundled && active && bundled !== active;
  const differentCml = installed && installed !== cml;
  return {
    name: 'host-versions', detail: parts.join(' · '),
    status: mismatch || differentCml || (daemonHome && !active) || (hasApp && !bundled) ? 'warn' : 'pass',
    ...(mismatch ? { fix: 'Check which Happy CLI launched this session before restarting.' } : {})
  };
}

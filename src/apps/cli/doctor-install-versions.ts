import * as fs from 'node:fs';
import * as path from 'node:path';

import { installAdvice } from './install-recovery.js';
import { parseNodeHookCommand } from './claude-settings-hooks.js';
import type { HookClient, HookNodeProbe } from './doctor-capture.js';
import { findClaudeMemoryPackage, findPathInstalls, safeVersion, type DoctorCheckResult } from './doctor.js';
import type { McpClientConfigRead } from './mcp-client-config.js';

interface InstallInputs {
  packageRoot: string;
  hooks: readonly HookClient[];
  mcp: readonly McpClientConfigRead[];
  pathEnv: string;
  cliSqlite?: DoctorCheckResult;
  probes?: ReadonlyMap<string, HookNodeProbe>;
}

type Source = 'cli' | 'registered' | 'path';
interface Copy {
  version?: string;
  clients: Set<string>;
  sources: Set<Source>;
}

/** Pick one next action while retaining all identified copies in the report. */
function versionGuidance(copies: Copy[]): { summary: string; fix?: string } {
  const registered = new Set<string>();
  const configured = new Set<string>();
  const all = new Set<string>();
  let unknownConfigured = false;
  let unknownPath = false;
  for (const { version, sources } of copies) {
    const configuredCopy = sources.has('cli') || sources.has('registered');
    if (!version) {
      if (configuredCopy) unknownConfigured = true;
      else unknownPath = true;
      continue;
    }
    if (sources.has('registered')) registered.add(version);
    if (configuredCopy) configured.add(version);
    all.add(version);
  }

  if (registered.size > 1) return {
    summary: 'Registered clients differ',
    fix: 'Check which hooks and MCP clients share data. Align those copies through their respective installers, restart clients and rerun doctor.'
  };
  if (configured.size > 1) return {
    summary: 'CLI differs from registered clients',
    fix: 'Confirm which CLI you intended to run. If it shares data with the registered clients, align their versions and restart affected clients.'
  };
  if (unknownConfigured) return {
    summary: 'Unverified CLI or registered version',
    fix: 'Verify the unknown CLI or client package with its installer before sharing data.'
  };
  if (all.size > 1) return {
    summary: 'PATH-only version difference',
    fix: 'Check which executable each shell or launcher selects, including relative commands and wrappers. A PATH entry alone does not prove use.'
  };
  if (unknownPath) return {
    summary: 'Unverified PATH candidate',
    fix: 'Check whether relative commands or wrappers select the unknown PATH entry, then verify its version with its installer.'
  };
  return { summary: 'Matching identified CML versions' };
}

/** Compare on-disk packages only. Never launch a PATH candidate or an MCP command. */
export function checkInstallVersions(input: InstallInputs): DoctorCheckResult | undefined {
  const copies = new Map<string, Copy>();
  function record(target: string, source: Source, client: string): void {
    if (!path.isAbsolute(target)) return;
    let file: string;
    try {
      file = fs.realpathSync(target);
      if (!fs.statSync(file).isFile()) return;
    } catch {
      // Missing targets belong to the separate hooks and MCP checks.
      return;
    }
    const pkg = findClaudeMemoryPackage(file, manifest => {
      const stat = fs.statSync(manifest);
      if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Invalid package manifest');
      return fs.readFileSync(manifest, 'utf8');
    });
    if (!pkg) return;
    const copy = copies.get(pkg.packageRoot) ?? {
      version: safeVersion(pkg.version), clients: new Set<string>(), sources: new Set<Source>()
    };
    copy.sources.add(source);
    copy.clients.add(client);
    copies.set(pkg.packageRoot, copy);
  }

  const sqlite = input.cliSqlite ? `, SQLite ${input.cliSqlite.status}` : '';
  record(path.join(input.packageRoot, 'package.json'), 'cli', `CLI (Node ${process.version}${sqlite})`);
  for (const { client, commands } of input.hooks) {
    for (const command of commands) {
      const parsed = parseNodeHookCommand(command);
      if (!parsed) continue;
      const probe = input.probes?.get(command);
      const runtime = probe?.outcome === 'missing'
        ? ' (Node missing, SQLite unchecked)'
        : probe ? ` (Node ${probe.nodeVersion ?? 'unknown'}, SQLite ${probe.outcome})` : '';
      record(parsed.target, 'registered', client + runtime);
    }
  }
  for (const read of input.mcp) {
    if (read.error) continue;
    for (const server of read.servers) {
      // Only the literal first script argument is unambiguous. Skip Node flags and wrappers.
      const target = /^node(?:\.exe)?$/i.test(path.basename(server.command)) ? server.args[0] : server.command;
      if (target) record(target, 'registered', `MCP ${read.client}`);
    }
  }
  for (const name of ['claude-memory-layer', 'claude-memory-layer-mcp']) {
    for (const binary of findPathInstalls(name, input.pathEnv)) {
      record(binary.resolvedPath, 'path', `PATH ${name}`);
    }
  }
  if (copies.size < 2) return undefined;

  const { summary, fix } = versionGuidance([...copies.values()]);
  const rows = Array.from(copies, ([root, { version, clients }]) => {
    return `CML ${version ?? 'unknown'} at ${JSON.stringify(root)} [${[...clients].join(', ')}] (${installAdvice(root)})`;
  });
  return {
    name: 'install-versions',
    status: fix ? 'warn' : 'pass',
    detail: `${summary} on disk: ${rows.join('; ')}`,
    ...(fix ? { fix } : {})
  };
}

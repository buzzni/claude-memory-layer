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

/** Compare on-disk packages only. Never launch a PATH candidate or an MCP command. */
export function checkInstallVersions(input: InstallInputs): DoctorCheckResult | undefined {
  const copies = new Map<string, { version?: string; clients: Set<string> }>();
  function record(target: string, client: string): void {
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
    const copy = copies.get(pkg.packageRoot) ?? { version: safeVersion(pkg.version), clients: new Set<string>() };
    copy.clients.add(client);
    copies.set(pkg.packageRoot, copy);
  }

  const sqlite = input.cliSqlite ? `, SQLite ${input.cliSqlite.status}` : '';
  record(path.join(input.packageRoot, 'package.json'), `CLI (Node ${process.version}${sqlite})`);
  for (const { client, commands } of input.hooks) {
    for (const command of commands) {
      const parsed = parseNodeHookCommand(command);
      if (!parsed) continue;
      const probe = input.probes?.get(command);
      const runtime = probe?.outcome === 'missing'
        ? ' (Node missing, SQLite unchecked)'
        : probe ? ` (Node ${probe.nodeVersion ?? 'unknown'}, SQLite ${probe.outcome})` : '';
      record(parsed.target, client + runtime);
    }
  }
  for (const read of input.mcp) {
    if (read.error) continue;
    for (const server of read.servers) {
      // Only the literal first script argument is unambiguous. Skip Node flags and wrappers.
      const target = /^node(?:\.exe)?$/i.test(path.basename(server.command)) ? server.args[0] : server.command;
      if (target) record(target, `MCP ${read.client}`);
    }
  }
  for (const name of ['claude-memory-layer', 'claude-memory-layer-mcp']) {
    for (const binary of findPathInstalls(name, input.pathEnv)) {
      record(binary.resolvedPath, `PATH ${name}`);
    }
  }
  if (copies.size < 2) return undefined;

  const known = new Set<string>();
  let unknown = false;
  const rows = Array.from(copies, ([root, { version, clients }]) => {
    if (version) known.add(version);
    else unknown = true;
    return `CML ${version ?? 'unknown'} at ${JSON.stringify(root)} [${[...clients].join(', ')}] (${installAdvice(root)})`;
  });
  const mismatch = known.size > 1;
  const summary = mismatch ? 'CML version mismatch' : unknown ? 'Unverified CML versions' : 'Matching CML versions';
  return {
    name: 'install-versions',
    status: mismatch || unknown ? 'warn' : 'pass',
    detail: `${summary} on disk: ${rows.join('; ')}`,
    ...(mismatch || unknown ? {
      fix: 'Verify each copy with its package manager. Align versions before sharing data, restart clients and rerun doctor.'
    } : {})
  };
}

/**
 * The Node a registered hook command names.
 *
 * A bare `node` is whichever one the client's PATH finds first. That can be a
 * Node this package's native modules were not built for, and then every hook
 * fails to open the store, exits 0 and stores nothing. `install` therefore
 * names the Node it runs under, after checking that this Node opens the store.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export interface HookNodeRuntimeDeps {
  execPath?: string;
  platform?: NodeJS.Platform;
  existsImpl?: (filePath: string) => boolean;
  realpathImpl?: (filePath: string) => string;
}

/** `<prefix>/bin/node` for a package npm keeps at `<prefix>/lib/node_modules/<name>`. */
function npmPrefixNode(pluginPath: string): string | null {
  const nodeModules = path.dirname(path.dirname(pluginPath));
  const lib = path.dirname(nodeModules);
  if (path.basename(nodeModules) !== 'node_modules' || path.basename(lib) !== 'lib') return null;
  return path.join(path.dirname(lib), 'bin', 'node');
}

/**
 * The running Node, by the path that lasts longest.
 *
 * process.execPath has links resolved, so under Homebrew it is a Cellar path
 * that the next upgrade removes. When the package's own npm prefix holds this
 * same Node as `bin/node`, the hook names that path: it moves with the package
 * and stays valid when the binary behind it is replaced.
 *
 * Windows keeps `node`. Claude Code runs hooks there through Git Bash or
 * PowerShell, and no one spelling of a quoted executable path runs in both.
 */
export function resolveHookNodePath(pluginPath: string, deps: HookNodeRuntimeDeps = {}): string {
  if ((deps.platform ?? process.platform) === 'win32') return 'node';

  const execPath = deps.execPath ?? process.execPath;
  const existsImpl = deps.existsImpl ?? fs.existsSync;
  const realpathImpl = deps.realpathImpl ?? fs.realpathSync;
  const prefixNode = npmPrefixNode(path.resolve(pluginPath));
  if (prefixNode && existsImpl(prefixNode)) {
    try {
      if (realpathImpl(prefixNode) === realpathImpl(execPath)) return prefixNode;
    } catch {
      // An unreadable link: the running Node below is the one known to work.
    }
  }
  return execPath;
}

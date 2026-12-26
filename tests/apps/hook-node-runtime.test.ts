import { describe, expect, it } from 'vitest';

import { resolveHookNodePath } from '../../src/apps/cli/hook-node-runtime.js';

/** A file system of links: each path and the file it resolves to. */
function links(map: Record<string, string>) {
  return {
    existsImpl: (file: string) => file in map,
    realpathImpl: (file: string) => {
      if (!(file in map)) throw new Error(`ENOENT: ${file}`);
      return map[file];
    }
  };
}

describe('resolveHookNodePath', () => {
  it("names the Node at the package's npm prefix when that is the Node running install", () => {
    // Homebrew: process.execPath is the Cellar path, which the next `brew upgrade node` removes.
    const cellar = '/opt/homebrew/Cellar/node/26.15.1_1/bin/node';

    expect(resolveHookNodePath('/opt/homebrew/lib/node_modules/claude-memory-layer/dist', {
      execPath: cellar,
      platform: 'darwin',
      ...links({ '/opt/homebrew/bin/node': cellar, [cellar]: cellar })
    })).toBe('/opt/homebrew/bin/node');
  });

  it('names the running Node when the Node at the prefix is another one', () => {
    const running = '/Users/me/.nvm/versions/node/v22.11.0/bin/node';

    expect(resolveHookNodePath('/opt/homebrew/lib/node_modules/claude-memory-layer/dist', {
      execPath: running,
      platform: 'darwin',
      ...links({ '/opt/homebrew/bin/node': '/opt/homebrew/Cellar/node/26.15.1_1/bin/node', [running]: running })
    })).toBe(running);
  });

  it('names the running Node when the prefix has no node', () => {
    const running = '/Users/me/.volta/tools/image/node/22.11.0/bin/node';

    expect(resolveHookNodePath('/Users/me/.volta/tools/image/packages/claude-memory-layer/lib/node_modules/claude-memory-layer/dist', {
      execPath: running,
      platform: 'linux',
      ...links({ [running]: running })
    })).toBe(running);
  });

  it('names the running Node for a package outside an npm prefix, such as a checkout', () => {
    const running = '/usr/local/bin/node';

    expect(resolveHookNodePath('/Users/me/src/claude-memory-layer/dist', {
      execPath: running,
      platform: 'linux',
      // A node that happens to sit two folders up is not this package's.
      ...links({ '/Users/me/bin/node': running, [running]: running })
    })).toBe(running);
  });

  it('names the running Node when the link at the prefix cannot be read', () => {
    const running = '/opt/node/bin/node';

    expect(resolveHookNodePath('/opt/tools/lib/node_modules/claude-memory-layer/dist', {
      execPath: running,
      platform: 'linux',
      existsImpl: () => true,
      realpathImpl: () => { throw new Error('EACCES'); }
    })).toBe(running);
  });

  it('keeps `node` on Windows, where no one spelling of a path runs in both hook shells', () => {
    expect(resolveHookNodePath('C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\claude-memory-layer\\dist', {
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      platform: 'win32',
      existsImpl: () => true,
      realpathImpl: (file) => file
    })).toBe('node');
  });
});

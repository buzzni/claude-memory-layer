/**
 * Build script for claude-memory-layer plugin
 * Uses esbuild for fast bundling
 */

import * as esbuild from 'esbuild';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

const outdir = 'dist';
const packageJson = JSON.parse(fs.readFileSync('package.json', 'utf-8')) as { version?: string };
const appVersion = packageJson.version ?? '0.0.0';

// Common build options (exported so tests bundle the hooks exactly as shipped)
export const commonOptions: esbuild.BuildOptions = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  sourcemap: true,
  external: [
    '@hono/node-server',
    '@hono/node-server/serve-static',
    '@lancedb/lancedb',
    '@xenova/transformers',
    '@huggingface/transformers',
    'duckdb',
    'better-sqlite3',
    'gpt-tokenizer',
    'commander',
    'mongodb',
    'zod',
    'hono',
    'hono/cors',
    'hono/logger'
  ],
  define: {
    'process.env.CLAUDE_MEMORY_LAYER_VERSION': JSON.stringify(appVersion)
  },
  banner: {
    js: `import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);`
  }
};

/** src/hooks/<name>.ts -> dist/hooks/<name>.js, in build order. */
export const HOOK_ENTRIES = [
  'session-start',
  'user-prompt-submit',
  // post-tool-use and post-tool-use-failure import post-tool-use-handler
  // only for a call they store.
  'post-tool-use-handler',
  'post-tool-use',
  'post-tool-use-failure',
  'stop',
  // Before session-end: a hook whose worker cannot load this falls back to
  // its own bundled copy, but a half-built dist should not need to.
  'session-end-handler',
  'session-end',
  'session-end-worker',
  'pre-compact',
  // pre-tool-use imports pre-tool-use-handler only when the pre-edit check is on.
  'pre-tool-use-handler',
  'pre-tool-use',
  'codex-session-start',
  'codex-user-prompt-submit',
  'codex-session-end',
  'codex-session-import-worker',
  'semantic-daemon'
];

async function build() {
  console.log('🔨 Building claude-memory-layer plugin...\n');

  // Clean output directory
  if (fs.existsSync(outdir)) {
    fs.rmSync(outdir, { recursive: true });
  }
  fs.mkdirSync(outdir, { recursive: true });

  // Build CLI app
  console.log('📦 Building CLI...');
  await esbuild.build({
    ...commonOptions,
    entryPoints: ['src/apps/cli/index.ts'],
    outfile: 'dist/cli/index.js'
  });

  // Build MCP stdio server bin
  console.log('📦 Building MCP server...');
  await esbuild.build({
    ...commonOptions,
    entryPoints: ['src/mcp/index.ts'],
    outfile: 'dist/mcp/index.js'
  });

  // Build hooks
  console.log('📦 Building hooks...');
  for (const hook of HOOK_ENTRIES) {
    await esbuild.build({
      ...commonOptions,
      entryPoints: [`src/hooks/${hook}.ts`],
      outfile: `dist/hooks/${hook}.js`
    });
  }

  // Build core modules as library
  console.log('📦 Building core modules...');
  await esbuild.build({
    ...commonOptions,
    entryPoints: ['src/index.ts'],
    outfile: 'dist/index.js'
  });

  await esbuild.build({
    ...commonOptions,
    entryPoints: ['src/core/index.ts'],
    outfile: 'dist/core/index.js'
  });

  // Build services
  console.log('📦 Building services...');
  await esbuild.build({
    ...commonOptions,
    entryPoints: ['src/services/memory-service.ts'],
    outfile: 'dist/services/memory-service.js'
  });
  await esbuild.build({
    ...commonOptions,
    entryPoints: ['src/services/lesson-host-service.ts'],
    outfile: 'dist/services/lesson-host-service.js'
  });
  await esbuild.build({
    ...commonOptions,
    entryPoints: ['src/services/recall-host-contract.ts'],
    outfile: 'dist/services/recall-host-contract.js'
  });
  await esbuild.build({
    ...commonOptions,
    entryPoints: ['src/services/codex-host-ingest.ts'],
    outfile: 'dist/services/codex-host-ingest.js'
  });

  await esbuild.build({
    ...commonOptions,
    entryPoints: ['scripts/lesson-host-service-dist-smoke.ts'],
    outfile: 'dist/services/host-check.js'
  });

  await esbuild.build({
    ...commonOptions,
    entryPoints: ['scripts/install-hook-check.ts'],
    outfile: 'dist/services/install-hook-check.js'
  });

  // Build server
  console.log('📦 Building server...');
  await esbuild.build({
    ...commonOptions,
    entryPoints: ['src/apps/server/index.ts'],
    outfile: 'dist/server/index.js',
    external: [...(commonOptions.external || []), 'hono']
  });

  // Build server API
  await esbuild.build({
    ...commonOptions,
    entryPoints: ['src/apps/server/api/index.ts'],
    outfile: 'dist/server/api/index.js',
    external: [...(commonOptions.external || []), 'hono']
  });

  // Copy plugin manifest
  console.log('📋 Copying plugin files...');
  fs.cpSync('.claude-plugin', path.join(outdir, '.claude-plugin'), { recursive: true });

  // Copy skills (must be a sibling of .claude-plugin/ for Claude Code to discover them)
  console.log('📋 Copying skills...');
  if (fs.existsSync('skills')) {
    fs.cpSync('skills', path.join(outdir, 'skills'), { recursive: true });
  }

  // Copy dashboard static files
  console.log('📋 Copying dashboard files...');
  const dashboardPath = 'src/apps/dashboard';
  if (fs.existsSync(dashboardPath)) {
    fs.cpSync(dashboardPath, path.join(outdir, 'ui'), { recursive: true });
  }

  console.log('\n✅ Build complete!');
  console.log(`\nOutput: ${outdir}/`);
  console.log('  - cli/index.js');
  console.log('  - mcp/index.js');
  console.log('  - index.js');
  console.log('  - hooks/*.js');
  console.log('  - core/index.js');
  console.log('  - services/memory-service.js');
  console.log('  - services/lesson-host-service.js');
  console.log('  - services/recall-host-contract.js');
  console.log('  - services/codex-host-ingest.js');
  console.log('  - server/index.js');
  console.log('  - ui/index.html');
  console.log('  - .claude-plugin/');
  console.log('  - skills/');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  build().catch((err) => {
    console.error('Build failed:', err);
    process.exit(1);
  });
}

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

/**
 * Claude Code keeps notes about a repository and loads their index itself.
 * Codex gets that index from the SessionStart hook: shown, never stored.
 */

const SESSION = 'codex-thread';
const DEPLOY_NOTE = '[Staging deploy](staging-deploy.md) — deploy through release-cli, never by hand';
const ACCOUNT_NOTE = '[Test accounts](test-accounts.md) — the shared account locks after three tries';

let home = '';
let project = '';

beforeEach(() => {
  vi.resetModules();
  home = realpathSync(mkdtempSync(join(tmpdir(), 'cml-claude-notes-')));
  project = join(home, 'work', 'my_app.web');
  mkdirSync(project, { recursive: true });
  vi.stubEnv('HOME', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', '');
  vi.stubEnv('CLAUDE_MEMORY_OPERATIONS_CONFIG_PATH', join(home, 'operations.json'));
  vi.stubEnv('CLAUDE_MEMORY_EVAL_DISABLE_SESSION_CONTEXT', '');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(async () => {
  const { reportHookDelivery } = await import('../../src/adapters/claude/hooks/hook-output.js');
  await reportHookDelivery({ status: 'failed' });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

function writeNotes(index: string, claudeHome = join(home, '.claude')): string {
  const directory = join(claudeHome, 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'), 'memory');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'MEMORY.md'), index);
  return directory;
}

function setNotesForCodex(enabled: boolean): void {
  writeFileSync(join(home, 'operations.json'), JSON.stringify({ claudeNotesForCodex: { enabled } }));
}

/** One hook process: every run starts from fresh modules. */
async function sessionStart({ cwd = project, deliveryClient = 'codex-host' } = {}): Promise<string> {
  vi.resetModules();
  const runtime = await import('../../src/adapters/claude/hooks/hook-runtime.js');
  vi.spyOn(runtime, 'readStdin').mockResolvedValue(JSON.stringify({ session_id: SESSION, cwd, source: 'startup' }));
  const { main } = await import('../../src/adapters/claude/hooks/session-start.js');
  return main({ maintenance: false, deliveryClient });
}

async function startContext(options?: { cwd?: string; deliveryClient?: string }): Promise<string> {
  return JSON.parse(await sessionStart(options)).hookSpecificOutput.additionalContext ?? '';
}

describe('Claude Code notes for Codex', () => {
  it('lists the notes and where to open them when Codex starts', async () => {
    const directory = writeNotes(`- ${DEPLOY_NOTE}\n- ${ACCOUNT_NOTE}\n`);
    setNotesForCodex(true);

    const context = await startContext();

    expect(context).toContain('## Claude Code Notes');
    expect(context).toContain(`\`${directory}\``);
    expect(context).toContain(`\n- ${DEPLOY_NOTE}\n- ${ACCOUNT_NOTE}\n`);
  });

  it('finds the notes of the main checkout from a worktree of it', async () => {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: project, stdio: 'ignore' });
    git('init');
    git('commit', '--allow-empty', '-m', 'init');
    const worktree = join(home, 'elsewhere', 'feature');
    git('worktree', 'add', worktree);
    writeNotes(`- ${DEPLOY_NOTE}\n`);
    setNotesForCodex(true);

    expect(await startContext({ cwd: worktree })).toContain(DEPLOY_NOTE);
  });

  it('follows CLAUDE_CONFIG_DIR, where Claude Code keeps them then', async () => {
    const claudeHome = join(home, 'claude-config');
    vi.stubEnv('CLAUDE_CONFIG_DIR', claudeHome);
    writeNotes(`- ${ACCOUNT_NOTE}\n`);
    writeNotes(`- ${DEPLOY_NOTE}\n`, claudeHome);
    setNotesForCodex(true);

    const context = await startContext();

    expect(context).toContain(DEPLOY_NOTE);
    expect(context).not.toContain(ACCOUNT_NOTE);
  });

  it('shows nothing to Codex until it is switched on', async () => {
    writeNotes(`- ${DEPLOY_NOTE}\n`);
    expect(await startContext()).toBe('');

    setNotesForCodex(false);
    expect(await startContext()).toBe('');
  });

  it('shows nothing to Claude Code, which loads them itself', async () => {
    writeNotes(`- ${DEPLOY_NOTE}\n`);
    setNotesForCodex(true);

    expect(await startContext({ deliveryClient: 'claude-hook' })).toBe('');
  });

  it('adds nothing when the project has no notes', async () => {
    setNotesForCodex(true);
    expect(await startContext()).toBe('');

    writeNotes('\n---\n');
    expect(await startContext()).toBe('');
  });

  it('masks a credential in the index', async () => {
    writeNotes('- [Staging login](staging-login.md) — password=hunter2-staging for the shared account\n');
    setNotesForCodex(true);

    const context = await startContext();

    expect(context).toContain('[Staging login](staging-login.md)');
    expect(context).not.toContain('hunter2-staging');
  });

  it('keeps a heading or free text of the index inside the list', async () => {
    writeNotes(`# Memory index\n\n## Deploy\n* ${DEPLOY_NOTE}\n  - ${ACCOUNT_NOTE}\n**Always** ask first.\n`);
    setNotesForCodex(true);

    const context = await startContext();

    expect(context).toContain(`\n- Memory index\n- Deploy\n- ${DEPLOY_NOTE}\n- ${ACCOUNT_NOTE}\n- **Always** ask first.\n`);
    expect(context.match(/^#/gm)).toHaveLength(1);
  });

  it('says when lines are missing, also those an unclosed <private> tag hides', async () => {
    writeNotes(`- ${DEPLOY_NOTE}\n- [Tags](tags.md) — the <private> tag hides text\n- ${ACCOUNT_NOTE}\n`);
    setNotesForCodex(true);

    const context = await startContext();

    expect(context).toContain(DEPLOY_NOTE);
    expect(context).not.toContain(ACCOUNT_NOTE);
    expect(context).toContain('(2 of 3 lines; `MEMORY.md` in that folder has them all.)');
  });

  it('does not leave half a character where it cuts a line', async () => {
    writeNotes(['a', 'aa'].map((lead) => `- ${lead}${'😀'.repeat(300)}`).join('\n'));
    setNotesForCodex(true);

    // Codex rejects the whole message over one.
    expect(await startContext()).not.toMatch(/\p{Cs}/u);
  });

  it('shortens long lines before it leaves one out, and then leaves out the first ones', async () => {
    const note = (i: number) => `[Note ${i}](note-${i}.md) — ${'이 저장소에서 배포할 때 확인할 순서 '.repeat(20)}`;
    const index = (count: number) => Array.from({ length: count }, (_, i) => `- ${note(i)}`).join('\n');
    setNotesForCodex(true);

    writeNotes(index(3));
    expect((await startContext()).match(/^- \[Note/gm)).toHaveLength(3);

    writeNotes(index(25));
    const shortened = await startContext();
    expect(shortened.match(/^- \[Note/gm)).toHaveLength(25);
    expect(shortened).not.toContain('MEMORY.md');

    writeNotes(index(200));
    const cut = await startContext();
    expect(cut).toContain('- [Note 199](note-199.md)');
    expect(cut).not.toContain('- [Note 0](note-0.md)');
    const shown = cut.match(/^- \[Note/gm)!.length;
    expect(cut).toContain(`(${shown} of 200 lines; \`MEMORY.md\` in that folder has them all.)`);
    expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(8_000);

    writeNotes(Array.from({ length: 5_000 }, (_, i) => `- n${i}`).join('\n'));
    expect(await startContext()).toContain('(200 of 5000 lines;');
  });

  it('leaves none of it in the store, neither when it is shown nor when the request is imported', async () => {
    writeNotes(`- ${DEPLOY_NOTE}\n`);
    setNotesForCodex(true);
    const { tagRecalledMemory } = await import('../../src/adapters/claude/hooks/hook-output.js');
    const block = JSON.parse(tagRecalledMemory(await sessionStart())).hookSpecificOutput.additionalContext;
    expect(block).toContain(DEPLOY_NOTE);

    const { importCodexCompletedTurns } = await import('../../src/services/codex-host-ingest.js');
    const { getProjectStoragePath, hashProjectPath } = await import('../../src/core/registry/project-path.js');
    const { MemoryService, DISABLED_SHARED_STORE_CONFIG } = await import('../../src/services/memory-service.js');
    const at = new Date().toISOString();
    await importCodexCompletedTurns(
      { projectPath: project, transcriptPath: join(home, 'rollout.jsonl'), sessionId: SESSION, throughTurnId: 'turn-1' },
      {
        readTranscript: async () => ({ sessionId: SESSION, cwd: project, turns: [{
          turnId: 'turn-1', cwd: project, userMessages: [`${block}\n\n결제 화면 문구를 바꿔줘`],
          assistantResponse: '문구를 바꿨습니다.', startedAt: at, completedAt: at
        }] }),
        hashProjectPath, writeStatus: () => undefined,
        createService: async () => new MemoryService({
          storagePath: getProjectStoragePath(project), projectPath: project, projectHash: hashProjectPath(project),
          lightweightMode: true, analyticsEnabled: false, sharedStoreConfig: DISABLED_SHARED_STORE_CONFIG
        })
      }
    );

    const db = new Database(join(getProjectStoragePath(project), 'events.sqlite'), { readonly: true });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[];
    const stored = tables.map((table) => JSON.stringify(db.prepare(`SELECT * FROM "${table}"`).all())).join('\n');
    db.close();
    expect(stored).toContain('결제 화면 문구를 바꿔줘');
    expect(stored).not.toContain('release-cli');
    expect(stored).not.toContain('Claude Code Notes');
  });
});

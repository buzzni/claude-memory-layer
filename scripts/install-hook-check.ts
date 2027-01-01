// Runs in its own process under a disposable HOME. Exercise the published
// entry points, including their fail-open behaviour on native binding errors.
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const home = process.cwd();
if (home !== process.env.HOME || process.env.CML_RECOVERY_CHECK !== '1') throw new Error('Expected isolated HOME');
const cwd = join(home, 'project');
mkdirSync(cwd);
const hooks = join(__dirname, "..", "hooks");
const env = {
  ...process.env,
  CLAUDE_MEMORY_RETRIEVAL_MODE: 'keyword',
  CLAUDE_MEMORY_SUMMARY_MODE: 'rule',
  CLAUDE_MEMORY_SEMANTIC_SOCKET: join(home, 'unused.sock')
};

function run(file: string, session: string, data: Record<string, unknown>) {
  const result = spawnSync(process.execPath, [join(hooks, file)], {
    cwd, env, timeout: 8000, killSignal: 'SIGKILL', encoding: 'utf8', maxBuffer: 65536,
    input: JSON.stringify({ session_id: session, cwd, transcript_path: join(home, session + '.jsonl'), ...data })
  });
  if (result.error || result.status !== 0) throw new Error('Hook process failed');
  return result.stdout;
}

const key = 'zebracobalt' + Date.now();
const answer = `Decision: the ${key} retry budget is 7 attempts with exponential backoff capped at 30 seconds.`;
run('user-prompt-submit.js', 'recovery-source', {
  hook_event_name: 'UserPromptSubmit', prompt: `How do we configure the ${key} retry budget for uploads?`
});
writeFileSync(join(home, 'recovery-source.jsonl'), JSON.stringify({
  type: 'assistant', timestamp: new Date().toISOString(), uuid: 'test-answer',
  message: { role: 'assistant', content: [{ type: 'text', text: answer }] }
}) + '\n');
run('stop.js', 'recovery-source', { hook_event_name: 'Stop', stop_hook_active: false });
const result = run('user-prompt-submit.js', 'recovery-reader', {
  hook_event_name: 'UserPromptSubmit', prompt: `What retry budget did we decide for ${key} uploads?`
});
const context = JSON.parse(result).hookSpecificOutput?.additionalContext;
if (typeof context !== 'string' || !context.includes(key) || !context.includes('7 attempts')) {
  throw new Error('Stored answer was not recalled');
}
console.log('recovery-hooks-ok');

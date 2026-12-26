/**
 * Session History Importer
 * Imports existing Claude Code conversation history into memory
 *
 * Claude Code stores session history in:
 * ~/.claude/projects/<project-hash>/<session-id>.jsonl
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as readline from 'readline';
import { randomUUID } from 'crypto';
import { MemoryService } from './memory-service.js';
import { registerTerminalSession } from '../core/registry/session-registry.js';
import { mergeAgentResponseBlocks, truncateAgentResponse } from './turn-buffering.js';
import {
  planPromptStorage,
  promptClassifierMetadata,
  redactPromptAsStoredBeforeSettling,
  redactPromptAsStoredBeforeUnclosedMasking,
  redactPromptForStorage
} from '../core/prompt-normalizer.js';
import { showsAllTextOf } from '../core/privacy/index.js';
import { citedMemoryNumbers } from '../core/retrieval-quality.js';
import { isHarnessBoilerplate } from '../core/harness-boilerplate.js';
import { reconcileSessionTranscript } from '../adapters/claude/hooks/session-end-reconcile.js';
import { isProviderScratchProjectDir } from '../adapters/llm/cli-provider.js';
import type { TurnTrigger } from '../core/turn-state.js';
import type { EventDeletionAuditInput } from '../core/operations/governance-audit.js';

export type ProgressEvent =
  | { phase: 'scan'; message: string }
  | { phase: 'session-start'; sessionIndex: number; totalSessions: number; filePath: string }
  | { phase: 'session-progress'; sessionIndex: number; messagesProcessed: number; imported: number; skipped: number }
  | { phase: 'session-done'; sessionIndex: number; importedPrompts: number; importedResponses: number; skipped: number }
  | { phase: 'embedding'; processed: number; total: number }
  | { phase: 'done'; result: ImportResult };

export interface ImportOptions {
  projectPath?: string;
  sessionId?: string;
  limit?: number;
  /** Limit how many matching sessions are imported. Useful for freshness jobs that only need the latest active session. */
  sessionLimit?: number;
  skipExisting?: boolean;
  force?: boolean;
  /** Who ran the import (`cli`, `mcp`), recorded on the audit row a forced reimport's delete writes. */
  auditActor?: string;
  verbose?: boolean;
  onProgress?: (event: ProgressEvent) => void;
}

/**
 * Why a force reimport does not run under a message limit it can reach: the
 * reimport stops at the limit, so the rows past it would be deleted and not
 * put back.
 */
export const FORCE_REIMPORT_LIMIT_REFUSAL = 'a message limit would drop the rows past it; rerun without a limit';

/** The reason in an import error for a session whose force reimport was skipped; it holds no path. */
export function forceSkipReason(error: string): string | undefined {
  return /^Skipped force reimport \(([^)]*)\)/.exec(error)?.[1];
}

/** Audit entry for the delete a forced reimport runs; the source path stays out of it. */
export function sessionReimportAudit(
  sessionId: string,
  source: 'claude' | 'codex' | 'hermes',
  options: ImportOptions
): EventDeletionAuditInput {
  return {
    operation: 'session_reimport',
    actor: options.auditActor ?? 'import',
    targetType: 'session',
    targetId: sessionId,
    beforeJson: { source }
  };
}

export interface ImportResult {
  totalSessions: number;
  totalMessages: number;
  importedPrompts: number;
  importedResponses: number;
  skippedDuplicates: number;
  errors: string[];
}

export interface ClaudeMessage {
  type: string;
  message?: {
    role: string;
    content: string | Array<{ type: string; text?: string; name?: string; tool_use_id?: string }>;
  };
  sessionId?: string;
  timestamp?: string;
  /** Set by Claude Code on text it adds itself: skill bodies, notices, task notifications. */
  isMeta?: boolean;
  /** Set by Claude Code on the summary that starts a compacted conversation. */
  isCompactSummary?: boolean;
}

/**
 * Classify a JSONL entry into a logical message type:
 * - 'user_prompt': Real user input (string content or text blocks without tool_result)
 * - 'tool_result': Tool execution result (user message with tool_result blocks)
 * - 'agent_text': Assistant text response (text blocks)
 * - 'tool_use': Assistant tool call (tool_use blocks)
 * - 'thinking': Assistant thinking (thinking blocks)
 * - 'skip': Everything else (progress, system, summary, etc.)
 */
/**
 * Filter trivial user inputs that aren't worth storing.
 * Mirrors the shouldStorePrompt() logic from user-prompt-submit.ts.
 */
export function isWorthStoringPrompt(content: string): boolean {
  const trimmed = content.trim();
  if (isHarnessBoilerplate(trimmed)) return false;
  if (trimmed.startsWith('/')) return false;
  if (trimmed.length < 15) return false;
  if (!/[a-zA-Z가-힣]{2,}/.test(trimmed)) return false;
  return true;
}

function getFileMtimeMs(filePath: string): number {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

function selectRecentSessionFiles(files: string[], sessionLimit?: number): string[] {
  if (sessionLimit === undefined) return files;
  return [...files]
    .sort((a, b) => getFileMtimeMs(b) - getFileMtimeMs(a) || b.localeCompare(a))
    .slice(0, sessionLimit);
}

function parseSessionLimit(value?: number): number | undefined {
  if (value === undefined) return undefined;
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function applySessionLimit(files: string[], options: ImportOptions): string[] {
  return selectRecentSessionFiles(files, parseSessionLimit(options.sessionLimit));
}

function classifyEntry(entry: ClaudeMessage): 'user_prompt' | 'tool_result' | 'agent_text' | 'tool_use' | 'thinking' | 'skip' {
  if (entry.type !== 'user' && entry.type !== 'assistant') {
    return 'skip';
  }

  const content = entry.message?.content;
  if (!content) return 'skip';

  if (entry.type === 'user') {
    // The summary that starts a compacted conversation never reaches
    // UserPromptSubmit, so it neither stores a prompt nor opens a turn.
    if (entry.isCompactSummary === true) return 'skip';

    // String content = real user input
    if (typeof content === 'string') return 'user_prompt';

    // Array content: check for tool_result blocks
    if (Array.isArray(content)) {
      const hasToolResult = content.some(b => b.type === 'tool_result');
      if (hasToolResult) return 'tool_result';

      // Text-only blocks from user = real user input
      const hasText = content.some(b => b.type === 'text' && b.text);
      if (hasText) return 'user_prompt';
    }
    return 'skip';
  }

  // assistant type
  if (Array.isArray(content)) {
    const hasToolUse = content.some(b => b.type === 'tool_use');
    if (hasToolUse) return 'tool_use';

    const hasText = content.some(b => b.type === 'text' && b.text);
    if (hasText) return 'agent_text';

    const hasThinking = content.some(b => b.type === 'thinking');
    if (hasThinking) return 'thinking';
  } else if (typeof content === 'string' && content.length > 0) {
    return 'agent_text';
  }

  return 'skip';
}

export class SessionHistoryImporter {
  private readonly memoryService: MemoryService;
  private readonly claudeDir: string;

  constructor(memoryService: MemoryService) {
    this.memoryService = memoryService;
    this.claudeDir = path.join(os.homedir(), '.claude');
  }

  /**
   * Import all sessions from a project
   */
  async importProject(projectPath: string, options: ImportOptions = {}): Promise<ImportResult> {
    const result: ImportResult = {
      totalSessions: 0,
      totalMessages: 0,
      importedPrompts: 0,
      importedResponses: 0,
      skippedDuplicates: 0,
      errors: []
    };

    const onProgress = options.onProgress;

    // Find project directory
    onProgress?.({ phase: 'scan', message: 'Scanning for session files...' });
    const projectDirs = await this.findProjectDirs(projectPath);
    if (projectDirs.length === 0) {
      result.errors.push(`Project directory not found for: ${projectPath}`);
      return result;
    }

    // Find all session files across matched directories
    const allSessionFiles: string[] = [];
    for (const dir of projectDirs) {
      const files = await this.findSessionFiles(dir);
      allSessionFiles.push(...files);
    }
    const sessionFiles = [...new Set(allSessionFiles)];
    const selectedSessionFiles = applySessionLimit(sessionFiles, options);
    result.totalSessions = selectedSessionFiles.length;
    onProgress?.({
      phase: 'scan',
      message: `Found ${sessionFiles.length} sessions in ${projectDirs.length} matched project folder(s)`
    });

    if (options.verbose) {
      console.log(`Matched project folders:`);
      for (const dir of projectDirs) {
        console.log(`  - ${dir}`);
      }
      console.log(`Found ${sessionFiles.length} session files across matched folders`);
    }

    // Import each selected session
    for (let i = 0; i < selectedSessionFiles.length; i++) {
      const sessionFile = selectedSessionFiles[i];
      try {
        onProgress?.({ phase: 'session-start', sessionIndex: i, totalSessions: selectedSessionFiles.length, filePath: sessionFile });
        const sessionResult = await this.importSessionFile(sessionFile, {
          ...options,
          _sessionIndex: i,
        } as ImportOptions & { _sessionIndex: number });
        result.totalMessages += sessionResult.totalMessages;
        result.importedPrompts += sessionResult.importedPrompts;
        result.importedResponses += sessionResult.importedResponses;
        result.skippedDuplicates += sessionResult.skippedDuplicates;
        result.errors.push(...sessionResult.errors);
        onProgress?.({
          phase: 'session-done', sessionIndex: i,
          importedPrompts: sessionResult.importedPrompts,
          importedResponses: sessionResult.importedResponses,
          skipped: sessionResult.skippedDuplicates
        });
      } catch (error) {
        result.errors.push(`Failed to import ${sessionFile}: ${error}`);
      }
    }

    return result;
  }

  /**
   * Import a specific session file
   */
  /**
   * Pre-flight check used before a destructive force-reimport: returns true only
   * if the file can be opened and contains at least one line that parses as JSON.
   * Streams the file and short-circuits on the first valid record.
   */
  private async hasParseableContent(filePath: string): Promise<boolean> {
    let stream: fs.ReadStream | undefined;
    let rl: readline.Interface | undefined;
    try {
      stream = fs.createReadStream(filePath);
      rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
      for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          JSON.parse(trimmed);
          return true;
        } catch {
          // Keep scanning; a later line may be valid.
        }
      }
      return false;
    } catch {
      return false;
    } finally {
      rl?.close();
      stream?.close();
    }
  }

  /**
   * The most the import loop below can count against its message limit for
   * this file: one per prompt it stores or recognizes, one per response it
   * flushes. It follows the loop's parsing and turn rules; where the loop's
   * count depends on the store (hook responses stored, a copied-in prompt
   * skipped, an empty merge), it counts as if the loop counted.
   */
  private async countImportUpperBound(filePath: string): Promise<number> {
    const rl = readline.createInterface({ input: fs.createReadStream(filePath), crlfDelay: Infinity });
    let count = 0;
    let inTurn = false;
    let trigger: TurnTrigger = 'user';
    let buffered = false;
    const flush = () => {
      if (buffered && inTurn) { count++; buffered = false; }
    };
    try {
      for await (const line of rl) {
        let entry: ClaudeMessage;
        try { entry = JSON.parse(line) as ClaudeMessage; } catch { continue; }
        const msgClass = classifyEntry(entry);
        if (msgClass === 'user_prompt') {
          flush();
          const content = this.extractContent(entry);
          if (!content) continue;
          const plan = planPromptStorage(content);
          if (plan.normalized.kind !== 'user') {
            inTurn = true;
            trigger = plan.normalized.kind;
            continue;
          }
          if (!isWorthStoringPrompt(plan.normalized.requestText)) {
            if (trigger !== 'user') { inTurn = true; trigger = 'user'; }
            continue;
          }
          inTurn = true;
          trigger = 'user';
          count++;
        } else if (msgClass === 'agent_text' && this.extractContent(entry)) {
          buffered = true;
        }
      }
    } finally {
      rl.close();
    }
    flush();
    return count;
  }

  async importSessionFile(filePath: string, options: ImportOptions = {}): Promise<ImportResult> {
    const result: ImportResult = {
      totalSessions: 1,
      totalMessages: 0,
      importedPrompts: 0,
      importedResponses: 0,
      skippedDuplicates: 0,
      errors: []
    };

    if (!fs.existsSync(filePath)) {
      result.errors.push(`File not found: ${filePath}`);
      return result;
    }

    // Extract session ID from filename
    const sessionId = path.basename(filePath, '.jsonl');

    // Force reimport: delete only the rows an import from this file wrote.
    // Rows the hooks and the daemon wrote (prompts, responses, summaries, tool
    // observations) are not put back from the transcript, and a message limit
    // the import can reach stops it before the end of the transcript, so
    // neither could be put back. Validate that the source file is readable and
    // has at least one parseable record BEFORE the destructive delete, so a
    // corrupt/empty/unreadable file can never wipe the existing session with
    // nothing to re-import in its place.
    if (options.force) {
      if (!(await this.hasParseableContent(filePath))) {
        result.errors.push(`Skipped force reimport (no parseable records): ${filePath}`);
        return result;
      }
      const limit = options.limit || Infinity;
      if (Number.isFinite(limit) && await this.countImportUpperBound(filePath) >= limit) {
        result.errors.push(`Skipped force reimport (${FORCE_REIMPORT_LIMIT_REFUSAL}): ${filePath}`);
        return result;
      }
      const deleted = await this.memoryService.deleteSessionEvents(sessionId, {
        importedFrom: filePath,
        audit: sessionReimportAudit(sessionId, 'claude', options)
      });
      if (options.verbose && deleted > 0) {
        console.log(`  Deleted ${deleted} existing events for session ${sessionId}`);
      }
    }

    // Start session in memory
    await this.memoryService.startSession(sessionId, options.projectPath);

    // The hooks (Stop, SessionEnd reconcile) store a session's responses one
    // message each, normalized their own way; a merged copy of a turn matches
    // none of their rows and would be stored a second time. A session they
    // stored any response of has its responses stored the way the SessionEnd
    // reconcile does instead. Every row this importer stores carries
    // importedFrom; the hooks' rows never do.
    const sessionEvents = await this.memoryService.getSessionHistory(sessionId);
    const hooksStoredResponses = sessionEvents.some(
      (event) => event.eventType === 'agent_response' && typeof event.metadata?.importedFrom !== 'string'
    );
    const storedResponses = new Set(
      sessionEvents.filter((event) => event.eventType === 'agent_response').map((event) => event.content)
    );
    // How much of the transcript the responses are read from: all of it, or
    // as far as the limit let the prompt pass read.
    let transcriptBytes = fs.statSync(filePath).size;
    let consumedBytes = 0;

    // Read and parse JSONL file
    const fileStream = fs.createReadStream(filePath);
    const rl = readline.createInterface({
      input: fileStream,
      crlfDelay: Infinity
    });

    let lineCount = 0;
    const limit = options.limit || Infinity;
    const onProgress = options.onProgress;
    const sessionIndex = (options as ImportOptions & { _sessionIndex?: number })._sessionIndex ?? 0;
    let lastProgressAt = 0;

    // Turn grouping with buffering:
    // - Buffer assistant text blocks within a turn
    // - On new user_prompt or EOF, flush buffer as a single merged agent_response
    // - Filter out short transitional text (< 100 chars) like "Let me check..."
    let currentTurnId: string | null = null;
    let currentTurnTrigger: TurnTrigger = 'user';
    let textBuffer: string[] = [];
    let lastTimestamp: string | undefined;

    // Flush buffered text as a single agent_response
    const flushTextBuffer = async () => {
      if (textBuffer.length === 0 || !currentTurnId) return;

      const merged = mergeAgentResponseBlocks(textBuffer);
      if (!merged) { textBuffer = []; return; }
      const truncated = truncateAgentResponse(redactPromptForStorage(merged));

      // Earlier imports stored the merged response without the privacy
      // filter, before #311 with one pass of it, or before #269 with the text
      // after an unclosed tag kept; a re-import must not add the filtered copy
      // beside it. A force re-import deletes that row first (unless a lesson
      // cites it), so it replaces it. A form that hides text the filtered copy
      // shows proves nothing.
      const earlierForms = [merged, redactPromptAsStoredBeforeSettling(merged), redactPromptAsStoredBeforeUnclosedMasking(merged)]
        .map((form) => truncateAgentResponse(form));
      if (earlierForms.some((form) => form !== truncated && storedResponses.has(form) && showsAllTextOf(form, truncated))) {
        result.skippedDuplicates++;
        lineCount++;
        textBuffer = [];
        return;
      }

      const appendResult = await this.memoryService.storeAgentResponse(
        sessionId,
        truncated,
        {
          importedFrom: filePath,
          originalTimestamp: lastTimestamp,
          turnId: currentTurnId,
          ...(currentTurnTrigger !== 'user' ? { turnTrigger: currentTurnTrigger } : {})
        },
        citedMemoryNumbers(merged)
      );

      if (appendResult.success && appendResult.isDuplicate) {
        result.skippedDuplicates++;
      } else {
        result.importedResponses++;
      }
      lineCount++;
      textBuffer = [];
    };

    try {
    for await (const line of rl) {
      if (lineCount >= limit) {
        transcriptBytes = consumedBytes;
        break;
      }
      // Claude writes the transcript with \n line endings.
      consumedBytes += Buffer.byteLength(line) + 1;

      try {
        const entry = JSON.parse(line) as ClaudeMessage;
        result.totalMessages++;

        // History a resumed or forked session copied in belongs to the
        // session it was recorded under; the reconcile skips its responses,
        // so its prompts are skipped too.
        if (hooksStoredResponses && typeof entry.sessionId === 'string' && entry.sessionId !== sessionId) continue;

        const msgClass = classifyEntry(entry);

        if (msgClass === 'user_prompt') {
          // Flush previous turn's buffered responses before starting new turn
          await flushTextBuffer();

          const content = this.extractContent(entry);
          if (!content) continue;

          // Same policy as the native hook: host scaffolding is removed, then
          // the privacy filter runs on what is stored.
          const plan = planPromptStorage(content);

          // Other text Claude Code adds itself (a skill body, a notice) is no
          // request either and belongs to the turn it was added to.
          if (entry.isMeta === true && plan.normalized.kind === 'user') continue;

          // An automated notification still opens a turn so its reply is not
          // merged into the previous request's answer, but it is not a prompt.
          if (plan.normalized.kind !== 'user') {
            currentTurnId = randomUUID();
            currentTurnTrigger = plan.normalized.kind;
            result.skippedDuplicates++;
            continue;
          }

          // Skip trivial inputs: slash commands, very short, no real words
          if (!isWorthStoringPrompt(plan.normalized.requestText)) {
            // A short human reply after an automated turn still ends that
            // turn, so the answer that follows is not tagged as automated.
            // After a user turn the existing grouping is kept.
            if (currentTurnTrigger !== 'user') {
              currentTurnId = randomUUID();
              currentTurnTrigger = 'user';
            }
            result.skippedDuplicates++;
            continue;
          }

          // New turn starts with each real user prompt
          currentTurnId = randomUUID();
          currentTurnTrigger = 'user';

          // Earlier imports stored the raw prompt and the hook stored its
          // privacy-filtered form; either one means this prompt is already here.
          if (plan.legacyContents.length > 0 && await this.memoryService.hasSessionUserPrompt(sessionId, plan.legacyContents)) {
            result.skippedDuplicates++;
            lineCount++;
            continue;
          }

          const appendResult = await this.memoryService.storeUserPrompt(
            sessionId,
            plan.storedText,
            {
              importedFrom: filePath,
              originalTimestamp: entry.timestamp,
              turnId: currentTurnId,
              ...promptClassifierMetadata(plan.normalized)
            }
          );

          if (appendResult.success && appendResult.isDuplicate) {
            result.skippedDuplicates++;
          } else {
            result.importedPrompts++;
          }
          lineCount++;
        } else if (msgClass === 'agent_text' && !hooksStoredResponses) {
          // Buffer text instead of storing immediately
          const content = this.extractContent(entry);
          if (content) {
            textBuffer.push(content);
            lastTimestamp = entry.timestamp;
          }
        }
        // tool_result, tool_use, thinking, skip → ignored

        // Emit progress periodically
        const now = Date.now();
        if (now - lastProgressAt > 200) {
          lastProgressAt = now;
          onProgress?.({
            phase: 'session-progress',
            sessionIndex,
            messagesProcessed: result.totalMessages,
            imported: result.importedPrompts + result.importedResponses,
            skipped: result.skippedDuplicates
          });
        }
      } catch (parseError) {
        // Skip malformed lines
        result.errors.push(`Parse error on line: ${parseError}`);
      }
    }

    // Flush any remaining buffered text from the last turn
    await flushTextBuffer();
    } finally {
      // Always release the file descriptor, even if storing a record threw.
      rl.close();
      fileStream.close();
    }

    // After the prompts, so a turn from before the hooks were installed is
    // assigned the turn of the prompt just imported for it. The session may
    // still be running, so which message ends a turn is left to the hooks.
    if (hooksStoredResponses) {
      const reconciled = await reconcileSessionTranscript(
        this.memoryService,
        sessionId,
        filePath,
        { transcriptBytes, endedAt: new Date().toISOString(), openTurn: null },
        { provenance: { importedFrom: filePath }, keepLastMessage: false }
      );
      result.importedResponses += reconciled.recovered;
      result.skippedDuplicates += reconciled.alreadyStored;
      if (reconciled.failed > 0) result.errors.push(`Failed to store ${reconciled.failed} responses from ${filePath}`);
    }

    // End session
    await this.memoryService.endSession(sessionId);
    try {
      await this.memoryService.evaluateSessionHelpfulness(sessionId);
    } catch {
      // Import durability must not depend on optional analytics backfill.
    }

    // Register session in registry so projects API can map hash → path
    if (options.projectPath) {
      registerTerminalSession(sessionId, options.projectPath);
    }

    if (options.verbose) {
      console.log(`Imported ${result.importedPrompts} prompts, ${result.importedResponses} responses from ${filePath}`);
    }

    return result;
  }

  /**
   * Import all sessions from all projects
   */
  async importAll(options: ImportOptions = {}): Promise<ImportResult> {
    const result: ImportResult = {
      totalSessions: 0,
      totalMessages: 0,
      importedPrompts: 0,
      importedResponses: 0,
      skippedDuplicates: 0,
      errors: []
    };

    const onProgress = options.onProgress;

    const projectsDir = path.join(this.claudeDir, 'projects');
    if (!fs.existsSync(projectsDir)) {
      result.errors.push(`Projects directory not found: ${projectsDir}`);
      return result;
    }

    // Find all project directories and session files
    onProgress?.({ phase: 'scan', message: 'Scanning all projects...' });
    const projectDirs = this.listProjectDirs(projectsDir);

    // Collect all session files across all projects
    const allSessionFiles: string[] = [];
    for (const projectDir of projectDirs) {
      const sessionFiles = await this.findSessionFiles(projectDir);
      allSessionFiles.push(...sessionFiles);
    }
    onProgress?.({ phase: 'scan', message: `Found ${allSessionFiles.length} sessions across ${projectDirs.length} projects` });

    if (options.verbose) {
      console.log(`Found ${projectDirs.length} project directories, ${allSessionFiles.length} sessions`);
    }

    const selectedSessionFiles = applySessionLimit(allSessionFiles, options);
    result.totalSessions = selectedSessionFiles.length;
    onProgress?.({
      phase: 'scan',
      message: `Selected ${selectedSessionFiles.length} of ${allSessionFiles.length} session(s) for import`
    });

    // Import selected session files with progress tracking
    for (let i = 0; i < selectedSessionFiles.length; i++) {
      const sessionFile = selectedSessionFiles[i];
      try {
        onProgress?.({ phase: 'session-start', sessionIndex: i, totalSessions: selectedSessionFiles.length, filePath: sessionFile });
        const sessionResult = await this.importSessionFile(sessionFile, {
          ...options,
          _sessionIndex: i,
        } as ImportOptions & { _sessionIndex: number });
        result.totalMessages += sessionResult.totalMessages;
        result.importedPrompts += sessionResult.importedPrompts;
        result.importedResponses += sessionResult.importedResponses;
        result.skippedDuplicates += sessionResult.skippedDuplicates;
        result.errors.push(...sessionResult.errors);
        onProgress?.({
          phase: 'session-done', sessionIndex: i,
          importedPrompts: sessionResult.importedPrompts,
          importedResponses: sessionResult.importedResponses,
          skipped: sessionResult.skippedDuplicates
        });
      } catch (error) {
        result.errors.push(`Failed to process ${sessionFile}: ${error}`);
      }
    }

    return result;
  }

  /**
   * Find project directories from project path.
   * Supports wrappers (e.g. happy) that append extra path segments in folder names.
   */
  private async findProjectDirs(projectPath: string): Promise<string[]> {
    const projectsDir = path.join(this.claudeDir, 'projects');
    if (!fs.existsSync(projectsDir)) {
      return [];
    }

    const projectDirs = this.listProjectDirs(projectsDir);

    const normalizedPath = projectPath.replace(/\+/g, '/').replace(/\/$/, '');
    const normalizeToken = (value: string) => value
      .toLowerCase()
      .replace(/[\s_]+/g, '-')
      .replace(/\/+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');

    const normalizedDashed = normalizeToken(normalizedPath);
    const baseName = normalizeToken(path.basename(normalizedPath));

    const scored = projectDirs.map((dir) => {
      const dirName = path.basename(dir);
      const normalizedDirName = dirName.toLowerCase().replace(/[\s_]+/g, '-');
      let score = 0;

      // strong matches
      if (normalizedDirName.includes(normalizedDashed)) score += 100;
      if (normalizedDashed.includes(normalizedDirName)) score += 80;

      // basename signal (handles wrappers adding extra suffix)
      if (baseName && normalizedDirName.includes(baseName)) score += 30;

      // token overlap signal
      const pathTokens = normalizedDashed.split('-').filter(Boolean);
      const tokenHits = pathTokens.filter(t => t.length >= 3 && normalizedDirName.includes(t)).length;
      score += Math.min(tokenHits, 20);

      return { dir, score, dirName };
    }).filter(x => x.score > 0)
      .sort((a, b) => b.score - a.score);

    if (scored.length === 0) return [];

    // Keep close matches (same family) to include wrapper-generated variants
    const top = scored[0].score;
    const threshold = Math.max(30, top - 25);

    return scored
      .filter(x => x.score >= threshold)
      .map(x => x.dir);
  }

  /**
   * Project directories that hold Claude Code sessions. This tool's own
   * summary/lesson provider runs are not sessions (#230).
   */
  private listProjectDirs(projectsDir: string): string[] {
    return fs.readdirSync(projectsDir)
      .filter(name => !isProviderScratchProjectDir(name))
      .map(name => path.join(projectsDir, name))
      .filter(p => fs.statSync(p).isDirectory());
  }

  /**
   * Find all JSONL session files in a directory
   */
  private async findSessionFiles(dir: string): Promise<string[]> {
    if (!fs.existsSync(dir)) {
      return [];
    }

    return fs.readdirSync(dir)
      .filter(name => name.endsWith('.jsonl'))
      .map(name => path.join(dir, name))
      .filter(p => fs.statSync(p).isFile());
  }

  /**
   * Extract text content from Claude message
   */
  private extractContent(entry: ClaudeMessage): string | null {
    if (!entry.message?.content) {
      return null;
    }

    const content = entry.message.content;

    if (typeof content === 'string') {
      return content;
    }

    if (Array.isArray(content)) {
      // Extract text from content blocks
      const texts = content
        .filter(block => block.type === 'text' && block.text)
        .map(block => block.text as string);

      return texts.join('\n');
    }

    return null;
  }

  /**
   * List available sessions for import
   */
  async listAvailableSessions(projectPath?: string): Promise<Array<{
    sessionId: string;
    filePath: string;
    size: number;
    modifiedAt: Date;
  }>> {
    const sessions: Array<{
      sessionId: string;
      filePath: string;
      size: number;
      modifiedAt: Date;
    }> = [];

    let projectDirs: string[] = [];

    if (projectPath) {
      projectDirs = await this.findProjectDirs(projectPath);
    } else {
      const projectsDir = path.join(this.claudeDir, 'projects');
      if (fs.existsSync(projectsDir)) {
        projectDirs = this.listProjectDirs(projectsDir);
      }
    }

    for (const projectDir of projectDirs) {
      const sessionFiles = await this.findSessionFiles(projectDir);

      for (const filePath of sessionFiles) {
        const stats = fs.statSync(filePath);
        sessions.push({
          sessionId: path.basename(filePath, '.jsonl'),
          filePath,
          size: stats.size,
          modifiedAt: stats.mtime
        });
      }
    }

    // Sort by modified date (newest first)
    sessions.sort((a, b) => b.modifiedAt.getTime() - a.modifiedAt.getTime());

    return sessions;
  }
}

/**
 * Create importer with default memory service
 */
export function createSessionHistoryImporter(memoryService: MemoryService): SessionHistoryImporter {
  return new SessionHistoryImporter(memoryService);
}

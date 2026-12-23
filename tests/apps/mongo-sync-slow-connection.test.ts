/**
 * `mongo-sync` against a server that is slow to answer or absent. A machine under heavy load, or a VPN that is just
 * coming back, takes longer than a few seconds to reach MongoDB; that must not fail the run, and when a run does fail
 * its output must end with the reason, because callers such as Saycode keep only the tail of it.
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

import { BSON } from 'mongodb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { tsxArgs, tsxCommand } from '../helpers/tsx-process.js';

const OP_REPLY = 1;
const OP_QUERY = 2004;
const OP_MSG = 2013;

/** Enough of MongoDB for a push from an empty store: every command, the handshake included, succeeds. */
function reply(request: Buffer): Buffer {
  const body = Buffer.from(BSON.serialize({
    ok: 1,
    isWritablePrimary: true,
    minWireVersion: 0,
    maxWireVersion: 17,
    maxBsonObjectSize: 16_777_216,
    maxMessageSizeBytes: 48_000_000,
    maxWriteBatchSize: 100_000
  }));
  const legacy = request.readInt32LE(12) === OP_QUERY;
  const prefix = Buffer.alloc(legacy ? 20 : 5);
  if (legacy) prefix.writeInt32LE(1, 16);
  const header = Buffer.alloc(16);
  header.writeInt32LE(header.length + prefix.length + body.length, 0);
  header.writeInt32LE(request.readInt32LE(4), 8);
  header.writeInt32LE(legacy ? OP_REPLY : OP_MSG, 12);
  return Buffer.concat([header, prefix, body]);
}

function startMongo(answerAfterMs: number): Promise<net.Server> {
  let firstConnectionAt: number | null = null;
  const server = net.createServer((socket) => {
    firstConnectionAt ??= Date.now();
    const readyAt = firstConnectionAt + answerAfterMs;
    let pending = Buffer.alloc(0);
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 16 && pending.length >= pending.readInt32LE(0)) {
        const request = pending.subarray(0, pending.readInt32LE(0));
        pending = pending.subarray(request.length);
        setTimeout(() => { if (!socket.destroyed) socket.write(reply(request)); }, Math.max(0, readyAt - Date.now()));
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

describe('mongo-sync connection', () => {
  let home: string;
  let server: net.Server | undefined;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'cml-mongo-slow-'));
  });

  afterEach(() => {
    server?.close();
    server = undefined;
    fs.rmSync(home, { recursive: true, force: true });
  });

  function runPush(uri: string): Promise<{ code: number; output: string }> {
    return new Promise((resolve) => {
      execFile(
        tsxCommand,
        tsxArgs('src/apps/cli/index.ts', 'mongo-sync', '--project', home, '--mongo-project', 'p', '--direction', 'push'),
        { env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_MEMORY_MONGO_URI: uri, CLAUDE_MEMORY_MONGO_DB: 'x' } },
        (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, output: `${stdout}${stderr}`.trim() })
      );
    });
  }

  it('waits for a server that takes 6 seconds to answer', async () => {
    server = await startMongo(6_000);
    const { port } = server.address() as net.AddressInfo;

    const { code, output } = await runPush(`mongodb://127.0.0.1:${port}/?directConnection=true`);

    expect(output).toContain('pushed=0 pulled=0');
    expect(code).toBe(0);
  }, 60_000);

  it('ends a failed run with the reason, not with a stack trace', async () => {
    // Port 9 (discard) has no listener, so every attempt is refused until the short limit set here passes.
    const { code, output } = await runPush('mongodb://127.0.0.1:9/?directConnection=true&serverSelectionTimeoutMS=500');

    expect(code).toBe(1);
    expect(output).toBe(
      '[mongo-sync] Failed: MongoDB connection failed (mongodb://127.0.0.1:9/?***, db=x): MongoServerSelectionError (ECONNREFUSED)'
    );
  }, 60_000);
});

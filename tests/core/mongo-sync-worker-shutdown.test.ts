/**
 * Shutting a worker down while its first sync is still loading the MongoDB driver. There is no client to close yet,
 * so the sync itself has to notice, or it connects after the shutdown and nothing ever closes that connection.
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { MongoSyncWorker } from '../../src/core/mongo-sync-worker.js';
import { SQLiteEventStore } from '../../src/core/sqlite-event-store.js';
import { createGate } from '../helpers/fake-mongo.js';

const driver = vi.hoisted(() => ({ load: async () => {}, connect: vi.fn(async () => {}) }));

vi.mock('mongodb', async () => {
  await driver.load();
  return { MongoClient: class { connect = driver.connect; close = async () => {}; } };
});

let tempDir: string;
let store: SQLiteEventStore;

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cml-mongo-shutdown-'));
  store = new SQLiteEventStore(path.join(tempDir, 'events.sqlite'));
  await store.initialize();
});

afterEach(async () => {
  await store.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

it('does not connect when it was shut down while the driver was loading', async () => {
  const gate = createGate();
  driver.load = gate.wait;
  const worker = new MongoSyncWorker(store, { uri: 'mongodb://localhost/', dbName: 'db', projectKey: 'team' });

  const sync = worker.syncNow();
  await gate.reached;
  await worker.shutdown();
  gate.release();

  await expect(sync).rejects.toThrow('shut down');
  expect(driver.connect).not.toHaveBeenCalled();
});

import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildAuthenticatedTestApp } from '../test-app.js';

test('video chunks enforce size and order, support retries, and register one complete original', async (t) => {
  const storageRoot = await mkdtemp(join(tmpdir(), 'baby-timeline-chunks-'));
  const app = await buildAuthenticatedTestApp({ databasePath: ':memory:', mediaStorageRoot: storageRoot });
  t.after(async () => {
    await app.close();
    await rm(storageRoot, { recursive: true, force: true });
  });

  const child = app.db.prepare("INSERT INTO children (name) VALUES ('Test')").run();
  const moment = app.db
    .prepare("INSERT INTO moments (child_id, title, occurred_at) VALUES (?, 'Test', '2026-12-02T00:00:00Z')")
    .run(child.lastInsertRowid);
  const sizeBytes = 5 * 1024 * 1024 + 3;
  const start = await app.inject({
    method: 'POST',
    url: '/media/video-uploads',
    payload: {
      filename: 'original.mp4',
      contentType: 'video/mp4',
      sizeBytes,
      momentId: Number(moment.lastInsertRowid),
    },
  });
  assert.equal(start.statusCode, 201, start.body);
  const { id, chunkSize } = start.json();
  assert.equal(chunkSize, sizeBytes - 3);
  const url = `/media/video-uploads/${id}`;
  const sendChunk = (offset: number, payload: Buffer) =>
    app.inject({
      method: 'PATCH',
      url: `${url}?offset=${offset}`,
      headers: { 'content-type': 'application/octet-stream' },
      payload,
    });
  const complete = () => app.inject({ method: 'POST', url: `${url}/complete` });
  const first = Buffer.alloc(chunkSize, 0x71);
  const last = Buffer.from([0x10, 0x20, 0x30]);

  assert.equal((await sendChunk(0, Buffer.alloc(chunkSize + 1))).statusCode, 413);
  assert.equal((await sendChunk(chunkSize, last)).statusCode, 409);
  assert.equal((await complete()).statusCode, 409);
  assert.equal(Number(app.db.prepare('SELECT count(*) AS count FROM media_items').get()?.count), 0);

  const firstWrite = await sendChunk(0, first);
  assert.equal(firstWrite.statusCode, 200, firstWrite.body);
  assert.equal(firstWrite.json().offset, chunkSize);
  const progress = await app.inject({ method: 'GET', url });
  assert.equal(progress.headers['cache-control'], 'no-store');
  assert.equal(progress.json().offset, chunkSize);
  const retry = await sendChunk(0, first);
  assert.equal(retry.statusCode, 200, retry.body);
  assert.equal(retry.json().offset, chunkSize);
  assert.equal((await sendChunk(chunkSize, last)).json().offset, sizeBytes);

  const completed = await complete();
  assert.equal(completed.statusCode, 201, completed.body);
  const media = completed.json();
  assert.equal(media.sizeBytes, sizeBytes);
  assert.deepEqual((await complete()).json(), media);
  assert.equal(Number(app.db.prepare('SELECT count(*) AS count FROM media_items').get()?.count), 1);
  assert.deepEqual(await readdir(join(storageRoot, '.pending-video-uploads')), []);
  const download = await app.inject({ method: 'GET', url: `/media/${media.id}/file` });
  assert.equal(download.statusCode, 200);
  assert.deepEqual(download.rawPayload, Buffer.concat([first, last]));
});

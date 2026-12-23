import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeTransfers } from '../src/transferSummary.ts';

const base = { id: 't', direction: 'download', status: 'transferring', written: 0, total: 0, speed: 0 };

test('no active transfers produces no progress entries', () => {
  assert.deepEqual(summarizeTransfers([]), []);
  assert.deepEqual(summarizeTransfers([
    { ...base, id: 'a', status: 'done', written: 10, total: 10 },
    { ...base, id: 'b', status: 'error' },
    { ...base, id: 'c', status: 'cancelled' },
  ]), []);
});

test('active transfers aggregate per direction and prefer live progress', () => {
  const transfers = [
    { ...base, id: 'd1', direction: 'download', written: 10, total: 100, speed: 1 },
    { ...base, id: 'd2', direction: 'download', written: 20, total: 100, speed: 2 },
    { ...base, id: 'u1', direction: 'upload', status: 'waiting', written: 0, total: 0, speed: 0 },
    { ...base, id: 'done', direction: 'upload', status: 'done', written: 50, total: 50, speed: 9 },
  ];
  const live = {
    d1: { written: 50, total: 100, speed: 1000 },
    d2: { written: 50, total: 100, speed: 2000 },
  };
  const summary = summarizeTransfers(transfers, live);
  assert.equal(summary.length, 2);

  const download = summary.find(s => s.direction === 'download');
  assert.deepEqual(download, {
    direction: 'download', count: 2, written: 100, total: 200,
    speed: 3000, percent: 50, waiting: false,
  });

  const upload = summary.find(s => s.direction === 'upload');
  assert.deepEqual(upload, {
    direction: 'upload', count: 1, written: 0, total: 0,
    speed: 0, percent: 0, waiting: true,
  });
});

test('unknown total stays indeterminate instead of dividing by zero', () => {
  const summary = summarizeTransfers([
    { ...base, id: 'x', direction: 'upload', status: 'waiting', written: 0, total: 0 },
    { ...base, id: 'y', direction: 'upload', status: 'transferring', written: 12, total: 0, speed: 400 },
  ]);
  assert.equal(summary.length, 1);
  assert.equal(summary[0].percent, 0);
  assert.equal(summary[0].waiting, false);
  assert.equal(summary[0].speed, 400);
  assert.equal(summary[0].count, 2);
});

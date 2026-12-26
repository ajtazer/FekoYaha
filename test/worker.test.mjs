// Runs the Worker locally and checks the things that cost money or lose data
// when they break. Nothing is deployed or sent anywhere: npm test
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { after, before, test } from 'node:test';
import { unstable_dev } from 'wrangler';

const MB = 1024 * 1024;
const state = mkdtempSync(joinPath(tmpdir(), 'fekoyaha-test-'));
let worker;
let people = 0;

before(async () => {
  worker = await unstable_dev('test/worker.ts', {
    config: 'wrangler.toml',
    persistTo: state,
    vars: { ADMIN_PASSWORD: 'test' },
    logLevel: 'error',
    experimental: { disableExperimentalWarning: true, testMode: false },
  });
});
after(async () => {
  await worker.stop();
  rmSync(state, { recursive: true, force: true });
});

// Everyone gets an address of their own, unless the test says otherwise.
const call = async (path, { from = `10.0.0.${++people}`, headers, ...init } = {}) => {
  const res = await fetch(`http://${worker.address}:${worker.port}${path}`, { method: 'POST', ...init, headers: { 'CF-Connecting-IP': from, ...headers } });
  return { status: res.status, headers: res.headers, body: await res.text().then((t) => { try { return JSON.parse(t); } catch { return t; } }) };
};
const create = async (room) => { assert.equal((await call(`/api/room/${room}/create`)).status, 200); return room; };
const admin = (room, action, method = 'POST') => call(`/api/admin/room/${room}/${action}`, { method, headers: { Authorization: 'test' } });
const upload = (room, bytes, key = '') => call(`/api/room/${room}/upload-file`, { body: new Uint8Array(bytes), headers: { 'X-File-Name': 'photo.png', 'X-Room-Key': key } });
const reserve = async (room, address, size) => (await call('/reserve', { body: JSON.stringify({ room, address, size }) })).body;

// Connects and collects what arrives. until() waits for a message that matches.
async function join(room, nickname, { key = '', id = '' } = {}) {
  const socket = new WebSocket(`ws://${worker.address}:${worker.port}/api/room/${room}/ws?nickname=${nickname}&key=${key}&id=${id}`);
  const got = [];
  let check = () => {};
  socket.onmessage = (event) => { got.push(JSON.parse(event.data)); check(); };
  const until = (matches) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${nickname} only got ${JSON.stringify(got)}`)), 5000);
    check = () => { const found = got.find(matches); if (found) { clearTimeout(timer); resolve(found.payload); } };
    check();
  });
  const send = (content, id = crypto.randomUUID(), type = 'text') => { socket.send(JSON.stringify({ type: 'message', payload: { content, id, type } })); return id; };
  const remove = (id) => socket.send(JSON.stringify({ type: 'delete', payload: { id } }));
  await until((m) => m.type === 'users' || m.type === 'error');
  return { got, until, send, remove, close: () => socket.close() };
}
const text = (content) => (m) => m.type === 'message' && m.payload.content === content;

test('uploads stop at 500 MB a day per address, 1 GB per room, and 4 GB in all or in a day', async () => {
  for (let i = 0; i < 5; i++) assert.equal(await reserve('a', 'one', 100 * MB), null);
  assert.match(await reserve('b', 'one', 1), /500 MB of uploads for today/);
  for (let i = 0; i < 5; i++) assert.equal(await reserve('a', 'two', 100 * MB), null);
  assert.match(await reserve('a', 'three', 100 * MB), /room is full/);
  for (let i = 0; i < 30; i++) assert.equal(await reserve(`room${i}`, `person${i}`, 100 * MB), null);
  assert.match(await reserve('c', 'four', 100 * MB), /FekoYaha is full/);
  // Deleting a room frees its space, but the day's limit still counts its files.
  await admin('room29', 'delete');
  assert.match(await reserve('c', 'four', 100 * MB), /all the files it can for today/);
  await call('/next-day');
  assert.equal(await reserve('c', 'four', 100 * MB), null);
});

test('deleting a room removes its messages, its files and its place in the list', async () => {
  const room = await create('gone');
  // The test above used the space up, and deleting rooms frees it.
  for (let i = 0; i < 5; i++) await admin(`room${i}`, 'delete');
  const { body: file } = await upload(room, 1000);
  assert.equal((await call(file.fileUrl, { method: 'GET' })).status, 200);
  const asha = await join(room, 'asha');
  asha.send('secret');
  await asha.until(text('secret'));

  assert.equal((await admin(room, 'delete')).status, 200);
  assert.match((await asha.until((m) => m.type === 'error')).message, /deleted/);
  assert.equal((await call(file.fileUrl, { method: 'GET' })).status, 404);
  assert.equal((await call(`/api/room/${room}/info`, { method: 'GET' })).body.exists, false);
  assert.deepEqual((await admin(room, 'info', 'GET')).body.messages, []);
  const { body } = await call('/api/admin/rooms', { method: 'GET', headers: { Authorization: 'test' } });
  assert.ok(!body.rooms.some((r) => r.keyword === room));
  assert.match((await (await join(room, 'late')).until((m) => m.type === 'error')).message, /does not exist/);
});

test('a room that burns takes its messages and files with it when its time is up', async () => {
  const start = (room, burnAfterHours) => call(`/api/room/${room}/create`, { body: JSON.stringify({ burnAfterHours }) });
  assert.equal((await start('oops', 5)).status, 400);
  assert.equal((await start('burning', 1)).status, 200);
  const { body: file } = await upload('burning', 1000);
  const asha = await join('burning', 'asha');
  const { burnsAt } = await asha.until((m) => m.type === 'room-status');
  assert.ok(Math.abs(burnsAt - Date.now() - 3_600_000) < 60_000);

  await call('/burning/almost-burned');
  assert.match((await asha.until((m) => m.type === 'error')).message, /burned.*deleted/);
  assert.equal((await call(file.fileUrl, { method: 'GET' })).status, 404);
  assert.equal((await call('/api/room/burning/info', { method: 'GET' })).body.exists, false);

  // A room made with the same name starts fresh, and stays.
  await create('burning');
  assert.equal((await (await join('burning', 'late')).until((m) => m.type === 'room-status')).burnsAt, undefined);
});

test('a private room only opens for people with its PIN', async () => {
  const post = (action, pin) => call(`/api/room/diary/${action}`, { body: JSON.stringify({ pin }) });
  assert.equal((await post('create', '12345')).status, 400);
  const { key } = (await post('create', 'monkey7')).body;
  assert.equal((await call('/api/room/diary/info', { method: 'GET' })).body.mayEnter, false);
  assert.match((await (await join('diary', 'nosy')).until((m) => m.type === 'error')).message, /private/);
  assert.equal((await upload('diary', 10)).status, 403);

  assert.equal((await post('pin', 'monkey8')).status, 403);
  assert.equal((await post('pin', 'monkey7')).body.key, key);
  await (await join('diary', 'asha', { key })).until((m) => m.type === 'history');
  assert.equal((await upload('diary', 10, key)).status, 200);

  // After 100 wrong ones, even the right one has to wait. The key still works.
  await Promise.all(Array.from({ length: 99 }, () => post('pin', 'guess99')));
  assert.equal((await post('pin', 'monkey7')).status, 429);
  await (await join('diary', 'asha', { key })).until((m) => m.type === 'history');
});

test('files only go into rooms that exist and are open, and can be read in parts', async () => {
  assert.equal((await upload('nowhere', 10)).status, 404);
  const room = await create('files');
  const { body: file } = await upload(room, 1000);
  const part = (range) => call(file.fileUrl, { method: 'GET', headers: { Range: range } });
  assert.deepEqual([(await part('bytes=990-')).status, (await part('bytes=990-')).headers.get('content-range')], [206, 'bytes 990-999/1000']);
  assert.deepEqual([(await part('bytes=1000-')).status, (await part('bytes=1000-')).headers.get('content-range')], [416, 'bytes */1000']);
  await admin(room, 'lock');
  assert.equal((await upload(room, 10)).status, 403);
});

test('a message sent twice is posted once, and one that is refused says which', async () => {
  const room = await create('chat');
  const asha = await join(room, 'asha');
  const bilal = await join(room, 'bilal');
  const id = asha.send('hello');
  await bilal.until(text('hello'));
  asha.send('hello', id);
  const long = asha.send('x'.repeat(10_001));
  assert.equal((await asha.until((m) => m.type === 'error')).id, long);
  bilal.send('hi');
  await bilal.until(text('hi'));
  assert.equal(bilal.got.filter(text('hello')).length, 1);
  asha.close();
  assert.equal((await bilal.until((m) => m.type === 'users' && m.payload.count === 1 && bilal.got.indexOf(m) > 2)).count, 1);
});

test('people can only delete their own messages, whatever nickname they use', async () => {
  const room = await create('mine');
  const id = crypto.randomUUID();
  const asha = await join(room, 'asha', { id });
  const impostor = await join(room, 'asha');
  const { body: file } = await upload(room, 1000);
  const said = asha.send('oops');
  const sent = asha.send(file.fileUrl, undefined, 'image');
  await impostor.until(text(file.fileUrl));

  impostor.remove(said);
  assert.equal((await impostor.until((m) => m.type === 'error')).id, said);
  // Later, in another tab
  const { you, messages } = await asha.until((m) => m.type === 'history');
  assert.deepEqual([you.length, messages.length], [16, 1]);
  const again = await join(room, 'asha2', { id });
  assert.equal((await again.until((m) => m.type === 'history')).you, you);
  for (const one of [said, sent]) {
    again.remove(one);
    await impostor.until((m) => m.type === 'removed' && m.payload.id === one);
  }
  assert.equal((await call(file.fileUrl, { method: 'GET' })).status, 404);
  assert.equal((await (await join(room, 'late')).until((m) => m.type === 'history')).messages.length, 1);
  // Nobody else learns the ID, and the public one can't be used in its place.
  assert.ok(!JSON.stringify(impostor.got).includes(id));
  assert.notEqual((await (await join(await create('other'), 'asha', { id })).until((m) => m.type === 'history')).you, you);
});

test('one address can only try 30 passwords a minute', async () => {
  const tries = await Promise.all(Array.from({ length: 40 }, () => call('/api/admin/rooms', { method: 'GET', from: 'guesser', headers: { Authorization: 'wrong' } })));
  assert.equal(tries.filter((t) => t.status === 429).length, 10);
});

test('files expire after 7 days, except those from before the clean-up existed', async () => {
  const { body: file } = await upload(await create('aged'), 1000);
  const cleanUp = async (uploaded, now) => {
    const { status } = await call('/clean-up', { body: JSON.stringify({ uploaded: Date.parse(uploaded), now: Date.parse(now) }) });
    assert.equal(status, 200);
    return (await call(file.fileUrl, { method: 'GET' })).status;
  };
  assert.equal(await cleanUp('2026-12-18', '2027-06-01'), 200);
  assert.equal(await cleanUp('2026-12-27', '2027-01-03'), 200);
  assert.equal(await cleanUp('2026-12-27', '2027-01-04'), 404);
});

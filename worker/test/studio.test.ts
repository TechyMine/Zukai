import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { Framer, Vad, unpack, wav } from '../../zukai/src/features/studio/voiceAudio.js';

process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'offline-test';
const { context, promptData } = await import('../src/conversation.js');
const { registerChat } = await import('../src/chat.js');
const { TurnGate, Clauses, registerVoice } = await import('../src/voice.js');

test('branch selection includes pins once and excludes unrelated siblings', () => {
  const rows = ['root', 'sibling', 'leaf', 'pin'].map((id, i) => ({
    id,
    role: 'user',
    content: id,
    parent_message_id: i ? 'root' : null,
    modality: 'text',
  }));
  assert.deepEqual(
    context(rows, ['pin', 'root'], 'leaf').history.map((x) => x[1]),
    ['root', 'pin', 'leaf'],
  );
  assert.throws(() => context(rows, [], 'unknown'));
  assert.ok(!promptData('</source>').includes('<'));
});

test('barge-in cancels generation and drops stale packets on both ends', () => {
  const gate = new TurnGate(),
    old = gate.controller.signal;
  const data = gate.packet(Buffer.from([1, 0]), 0)!;
  const bytes = Uint8Array.from(data).buffer;
  assert.equal(unpack(bytes, 0)?.[0], 1);
  gate.interrupt();
  assert.ok(old.aborted);
  assert.equal(gate.packet(Buffer.alloc(2), 0), null);
  assert.equal(unpack(bytes, 1), null);
  assert.equal(wav(new Int16Array(320)).length, 684);
});

test('stereo hardware input produces 20ms frames and one end after normal silence', () => {
  const vad = new Vad(),
    framer = new Framer();
  let starts = 0,
    ends = 0,
    sent = 0;
  const frame = (pcm: Int16Array) =>
    vad.frame(
      pcm,
      false,
      false,
      false,
      'normal',
      () => sent++,
      () => starts++,
      () => ends++,
    );
  framer.push(new Int16Array(3840).fill(6000).buffer, 48000, 2, frame);
  assert.equal(sent, 2);
  for (let i = 0; i < 44; i++) frame(new Int16Array(320));
  assert.equal(ends, 0);
  frame(new Int16Array(320));
  assert.deepEqual([starts, ends], [1, 1]);
});

test('speech splits streamed clauses and removes source markers', () => {
  const splitter = new Clauses();
  assert.deepEqual(splitter.push('Read [1'), []);
  assert.deepEqual(splitter.push('] here. More'), ['Read  here.']);
  assert.equal(splitter.flush(), 'More');
});

test('chat and voice reject missing credentials before provider access', async () => {
  const app = Fastify();
  try {
    await app.register(websocket);
    await app.register(async (api) => {
      registerChat(api);
      registerVoice(api);
    });
    const id = '00000000-0000-4000-8000-000000000001';
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/chat/stream',
      payload: { documentId: id },
    });
    assert.equal(response.statusCode, 401);
    await assert.rejects(app.injectWS('/api/v1/voice/session?docId=' + id + '&sessionId=' + id), /401/);
  } finally {
    await app.close();
  }
});

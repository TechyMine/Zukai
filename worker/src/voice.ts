import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import {
  initialSources,
  answer,
  openThread,
  Pause,
  reserve,
  type Lang,
  type Thread,
} from './conversation.js';
import { speech } from './chat.js';
import { supabaseAdmin as db } from './supabase/client.js';
import { Governor } from './ai/governor.js';

const sarvamKeys = [
  ...new Set(
    (process.env.SARVAM_API_KEYS || '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
  ),
];
const sarvam = new Governor(sarvamKeys);
type Send = (type: string, fields?: Record<string, unknown>) => void;

export class Clauses {
  private text = '';
  push(delta: string) {
    const ready: string[] = [];
    for (const c of delta) {
      this.text += c;
      if (
        /[.?!;।\n]/u.test(c) ||
        (c === ',' && this.text.trim().split(/\s+/).length >= 10) ||
        (this.text.length > 800 && c === ' ')
      ) {
        const part = this.flush();
        if (part) ready.push(part);
      }
    }
    return ready;
  }
  flush() {
    const s = this.text.replace(/\[\d+\]|[*#]/g, '').trim();
    this.text = '';
    return s;
  }
}

export class TurnGate {
  sequence = 0;
  controller = new AbortController();
  interrupt() {
    this.controller.abort();
    this.controller = new AbortController();
    return ++this.sequence;
  }
  packet(data: Buffer, sequence: number) {
    if (sequence !== this.sequence) return null;
    const header = Buffer.alloc(4);
    header.writeUInt32BE(sequence);
    return Buffer.concat([header, data]);
  }
}

// The recognizer accepts only fixed-width PCM frames. Bound pre-connect buffering to one minute.
function recognize(
  lang: Lang,
  partial: (text: string) => void,
  final: (text: string) => void,
  fail: (e: unknown) => void,
) {
  const indian = sarvamKeys.length > 0 && process.env.VOICE_STT_PROVIDER !== 'gemini';
  const model = indian
    ? process.env.SARVAM_STT_MODEL || 'saaras:v4'
    : process.env.GEMINI_LIVE_MODEL || 'gemini-3.8-live';
  const p = indian ? sarvam.acquire(model, { rpm: 30, tpm: 100000, rpd: 1000 }, 1800) : reserve(model, 1800);
  if (!p.allowed) throw new Pause(p.seconds, p.reason);
  const hi = lang === 'hinglish';
  const url = indian
    ? 'wss://api.sarvam.ai/speech-to-text-realtime/ws?endpointing=manual&encoding=linear16&sample_rate=16000&stream_type=fast&model=' +
      encodeURIComponent(model) +
      '&language_code=' +
      (hi ? 'hi-IN&mode=codemix' : 'en-IN&mode=transcribe')
    : 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
  const upstream = new WebSocket(url, {
    headers: { [indian ? 'api-subscription-key' : 'x-goog-api-key']: p.key },
    handshakeTimeout: 10000,
  });
  let done = false,
    ready = false,
    ended = false,
    text = '';
  const pending: Buffer[] = [];
  const timer = setTimeout(() => error(new Error('Transcription timeout')), 80000);
  const close = () => {
    done = true;
    clearTimeout(timer);
    upstream.terminate();
  };
  function error(e: unknown) {
    if (!done) {
      close();
      fail(e);
    }
  }
  const send = (data: unknown) => upstream.send(JSON.stringify(data));
  const audio = (pcm: Buffer) => {
    const data = pcm.toString('base64');
    send(
      indian
        ? { event: 'audio_input', audio: data }
        : { realtimeInput: { audio: { data, mimeType: 'audio/pcm;rate=16000' } } },
    );
  };
  const end = () => send(indian ? { event: 'speech_end' } : { realtimeInput: { activityEnd: {} } });
  upstream.on('open', () => {
    if (!indian)
      send({
        setup: {
          model: 'models/' + model,
          inputAudioTranscription: {},
          generationConfig: { responseModalities: ['AUDIO'] },
          systemInstruction: { parts: [{ text: 'Briefly acknowledge only. Do not answer.' }] },
          realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
        },
      });
  });
  upstream.on('error', error);
  upstream.on('unexpected-response', (_, r) => {
    r.resume();
    if ([429, 503].includes(r.statusCode ?? 0)) {
      const sec = Math.max(60, Number(r.headers['retry-after']) || 0) + 2;
      p.cool(Date.now() + sec * 1000);
      error(new Pause(sec, 'STT_COOLDOWN'));
    } else error(new Error('STT rejected'));
  });
  upstream.on('close', () => error(new Error('Transcription disconnected')));
  upstream.on('message', (bytes) => {
    if (done) return;
    try {
      const e = JSON.parse(bytes.toString());
      if (e.error || e.event === 'error') throw new Error('Recognition failed');
      if (e.setupComplete || e.event === 'session.begin') {
        ready = true;
        send(indian ? { event: 'speech_start' } : { realtimeInput: { activityStart: {} } });
        pending.splice(0).forEach(audio);
        if (ended) end();
      }
      const content = e.serverContent;
      if (e.event === 'transcript.partial' || content?.inputTranscription?.text) {
        text = indian ? e.text : text + content.inputTranscription.text;
        partial(text);
      }
      if (e.event === 'transcript.final' || content?.turnComplete) {
        if (indian) text = e.text;
        close();
        final(text.trim().slice(0, 4000));
      }
    } catch (e) {
      error(e);
    }
  });
  return {
    close,
    write: (b: Buffer) => {
      if (ready) audio(b);
      else pending.push(b);
    },
    end: () => {
      ended = true;
      if (ready) end();
    },
  };
}

async function session(ws: WebSocket, t: Thread) {
  const send: Send = (type, data = {}) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type, ...data }));
  };
  const gate = new TurnGate();
  let lang = t.language,
    turnId = '',
    frames = 0,
    overview = '',
    started = false,
    mutedUntil = 0;
  let stt: ReturnType<typeof recognize> | undefined;
  let running: Promise<void> | undefined, assistantId: string | undefined;
  const status = (state: string, label = state) => send('status', { state, label });
  const heartbeat = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) ws.ping();
  }, 15000);
  const pause = (e: Pause) => {
    mutedUntil = Date.now() + e.seconds * 1000;
    send('quota_paused', {
      reason: e.reason,
      resumeAtEpochMs: mutedUntil,
      remainingSeconds: Math.ceil(e.seconds),
    });
  };
  const fail = (e: unknown) => {
    stt?.close();
    stt = undefined;
    if (e instanceof Pause) {
      pause(e);
      const seq = gate.sequence;
      setTimeout(() => {
        if (gate.sequence === seq && ws.readyState === WebSocket.OPEN) status('LISTENING');
      }, e.seconds * 1000).unref();
    } else {
      send('error', { message: 'Voice turn unavailable. Please try again.' });
      status('LISTENING');
    }
  };
  const interrupt = () => {
    gate.interrupt();
    stt?.close();
    stt = undefined;
    if (assistantId) {
      void db
        .from('chat_messages')
        .update({ is_partial: true, is_interrupted: true })
        .match(t.scope)
        .eq('id', assistantId)
        .then(() => {});
    }
    assistantId = undefined;
  };
  async function reply(question: string) {
    if (!question) {
      status('LISTENING');
      return;
    }
    const seq = gate.sequence,
      signal = gate.controller.signal,
      language = lang,
      id = turnId;
    const ref = overview;
    overview = '';
    send('stt_final', { turnId: id, text: question });
    status('CHECKING_DOC', 'CHECKING DOC');
    const split = new Clauses();
    const output = new AbortController();
    const audioSignal = AbortSignal.any([signal, output.signal]);
    let queue = Promise.resolve(),
      first = false,
      outputError: unknown;
    const enqueue = (value: string) => {
      if (!value) return;
      first = true;
      queue = queue
        .then(async () => {
          if (outputError || audioSignal.aborted) return;
          signal.throwIfAborted();
          let pcm: Buffer;
          while (true) {
            try {
              pcm = await speech(value, language, audioSignal);
              break;
            } catch (e) {
              if (!(e instanceof Pause)) throw e;
              pause(e);
              await wait(e.seconds * 1000, undefined, { signal: audioSignal });
            }
          }
          signal.throwIfAborted();
          audioSignal.throwIfAborted();
          const packet = gate.packet(pcm, seq);
          if (!packet || ws.readyState !== WebSocket.OPEN) return;
          status('SPEAKING');
          ws.send(packet);
          await wait(Math.ceil(pcm.length / 48), undefined, { signal: audioSignal });
        })
        .catch((e) => {
          outputError = e;
        });
    };
    const timer = setTimeout(() => {
      if (first || signal.aborted) return;
      const text =
        language === 'hinglish' ? 'Ek second, main check karta hoon.' : 'Let me check that section.';
      send('filler_cue', { turnId: id, text });
      enqueue(text);
    }, 2500);
    try {
      const result = await answer(
        t,
        { question, id: randomUUID(), parent: t.leaf, language, overview: ref, voice: true },
        signal,
        (type, data) => {
          if (signal.aborted) return;
          if (type === 'citations') {
            send('citations', { turnId: id, items: data.items });
            const page = (data.items as any[])[0]?.page_number;
            if (page) status('CHECKING_DOC', 'CHECKING DOC · p.' + page);
          }
          if (type === 'token') {
            assistantId = String(data.messageId);
            send('assistant_delta', { turnId: id, text: data.delta });
            split.push(String(data.delta)).forEach(enqueue);
          }
        },
      );
      clearTimeout(timer);
      enqueue(split.flush());
      await queue;
      signal.throwIfAborted();
      if (outputError) throw outputError;
      assistantId = undefined;
      send('turn_complete', { messageId: result, interrupted: false });
      status('LISTENING');
    } finally {
      clearTimeout(timer);
      output.abort();
      assistantId = undefined;
    }
  }
  const onText = async (m: any) => {
    if (m.type === 'session_start') {
      if (started || m.documentId !== t.doc.id || m.sessionId !== t.scope.session_id) throw new Error();
      lang = z.enum(['english', 'hinglish']).parse(m.language);
      started = true;
      status('LISTENING');
      return;
    }
    if (!started) throw new Error();
    if (m.type === 'barge_in') {
      interrupt();
      send('barge_in_ack', { cancelledTurnId: turnId, sequence: gate.sequence });
      status('LISTENING');
    } else if (m.type === 'speech_end') {
      stt?.end();
    } else if (m.type === 'discard_speech') {
      stt?.close();
      stt = undefined;
    } else if (m.type === 'set_language') lang = z.enum(['english', 'hinglish']).parse(m.language);
    else if (m.type === 'interrupt_audio_overview') {
      const at = z.number().finite().nonnegative().parse(m.offsetSeconds);
      const { data: track } = await db
        .from('audio_tracks')
        .select('id,duration_seconds')
        .eq('job_id', z.string().uuid().parse(m.audioJobId))
        .eq('document_id', t.doc.id)
        .eq('owner_id', t.scope.user_id)
        .single()
        .throwOnError();
      if (!track || at > track.duration_seconds + 1) throw new Error();
      const { data } = await db.from('transcripts').select('segments').eq('track_id', track.id).maybeSingle();
      const nearby = Array.isArray(data?.segments)
        ? data.segments
            .filter((s) => Math.abs(s.start_ms - at * 1000) < 20000)
            .map((s) => s.text)
            .join(' ')
        : '';
      overview = 'Overview at ' + at + ' seconds: ' + nearby.slice(0, 1600);
    } else if (m.type === 'save_turn_as_note') {
      const id = z.string().uuid().parse(m.messageId);
      await db
        .from('chat_messages')
        .update({ saved_as_note: true })
        .eq('id', id)
        .match(t.scope)
        .eq('modality', 'voice')
        .eq('role', 'assistant')
        .select('id')
        .single()
        .throwOnError();
      send('note_saved', { messageId: id });
    } else if (m.type === 'session_end') {
      interrupt();
      await running;
      ws.close(1000);
    }
  };
  let actions = Promise.resolve();
  ws.on('message', (raw, binary) => {
    actions = actions
      .then(async () => {
        if (!binary) {
          await onText(JSON.parse(raw.toString()));
          return;
        }
        if (!started || !Buffer.isBuffer(raw) || raw.length !== 640) throw new Error();
        if (Date.now() < mutedUntil) return;
        if (!stt) {
          if (running) await running;
          frames = 0;
          turnId = randomUUID();
          stt = recognize(
            lang,
            (text) => send('stt_partial', { turnId, text }),
            (text) => {
              stt = undefined;
              const seq = gate.sequence;
              running = reply(text)
                .catch((e) => {
                  if (gate.sequence === seq) fail(e);
                })
                .finally(() => {
                  running = undefined;
                });
            },
            fail,
          );
        }
        if (++frames > 3000) throw new Error();
        stt.write(raw);
      })
      .catch(fail);
  });
  ws.once('close', () => {
    clearInterval(heartbeat);
    interrupt();
  });
  ws.on('error', () => ws.terminate());
}

export function registerVoice(app: FastifyInstance) {
  const sessions = new WeakMap<object, Thread>();
  app.get(
    '/api/v1/voice/session',
    {
      websocket: true,
      preValidation: async (req, reply) => {
        const query = z.object({ docId: z.string().uuid(), sessionId: z.string().uuid() }).parse(req.query);
        const t: Thread = await openThread(req.headers.authorization, query.docId);
        if (t.scope.session_id !== query.sessionId) return reply.code(403).send();
        t.initialSources = await initialSources(t);
        sessions.set(req, t);
      },
    },
    (socket, req) => {
      void session(socket, sessions.get(req)!).catch(() => socket.terminate());
    },
  );
}

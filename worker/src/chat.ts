import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { supabaseAdmin as db } from './supabase/client.js';
import { openThread, answer, Problem, Pause, reserve, type Lang } from './conversation.js';
import { currentKey } from './ai/governor.js';
import { callGeminiTts, encodeMp3, pcmToWav } from './synthesis/ttsEngine.js';

const uuid = z.string().uuid();
const language = z.enum(['english', 'hinglish']);
const base = z.object({ documentId: uuid });
const schema = base.extend({
  question: z.string().trim().min(1).max(4000).optional(),
  language: language.default('english'),
  userMessageId: uuid.optional(),
  parentMessageId: uuid.nullable().optional(),
  allowAnalogies: z.boolean().default(false),
});
const streams = new Map<string, AbortController>();

export async function speech(text: string, lang: Lang, signal: AbortSignal) {
  const model = process.env.GEMINI_TTS_MODEL || 'gemini-2.5-flash-preview-tts';
  const permit = reserve(model, Math.ceil(text.length * 2.5) + 128);
  try {
    const pcm = await currentKey.run(permit.key, () =>
      callGeminiTts(text, lang === 'english' ? 'Puck' : 'Kore', model, signal),
    );
    permit.complete(Math.ceil(text.length / 3.5 + pcm.length / 1920));
    return pcm;
  } catch (e) {
    const seconds = (e as { retrySeconds?: number }).retrySeconds;
    if (seconds) {
      permit.cool(Date.now() + seconds * 1000);
      throw new Pause(seconds, '429_COOLDOWN');
    }
    throw e;
  }
}

export function registerChat(app: FastifyInstance) {
  app.setErrorHandler((err, req, reply) => {
    const e = err as Error;
    if (e instanceof z.ZodError) return reply.code(400).send({ error: 'Invalid request' });
    if (e instanceof Problem) return reply.code(e.status).send({ error: e.message });
    req.log.warn({ name: e.name, code: (e as any).code }, 'Studio request failed');
    return reply.code(500).send({ error: 'Could not complete request' });
  });
  app.post('/api/v1/chat/stream', async (req, reply) => {
    const r = schema.parse(req.body);
    const t = await openThread(req.headers.authorization, r.documentId);
    if (!r.question)
      return {
        sessionId: t.scope.session_id,
        history: t.rows,
        leaf: t.leaf,
        pins: t.pins,
        language: t.language,
        doc: {
          title: t.doc.title,
          pages: t.doc.page_count,
          format: t.doc.original_filename.split('.').pop(),
          starters: t.doc.starter_prompts,
        },
      };
    const id = r.userMessageId ?? randomUUID();
    const key = t.scope.user_id + ':' + id;
    if (streams.has(key)) throw new Problem(409, 'Already sending');
    const controller = new AbortController();
    streams.set(key, controller);
    const out = reply.raw;
    reply.hijack();
    out.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    out.on('close', () => controller.abort());
    const emit = (name: string, data: unknown) => {
      if (!out.destroyed) out.write('event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n');
    };
    const timer = setInterval(() => {
      if (!out.destroyed) out.write(': keep-alive\n\n');
    }, 15000);
    try {
      await answer(
        t,
        {
          id,
          question: r.question,
          language: r.language,
          analogies: r.allowAnalogies,
          parent: r.parentMessageId === undefined ? t.leaf : r.parentMessageId,
        },
        controller.signal,
        emit,
      );
    } catch (e) {
      if (e instanceof Pause)
        emit('quota_pause', { reason: e.reason, resumeAtEpochMs: Date.now() + e.seconds * 1000 });
      emit('error', {
        code: controller.signal.aborted
          ? 'CANCELLED'
          : e instanceof Pause
            ? 'QUOTA_EXHAUSTED'
            : 'RETRIEVAL_FAILED',
        message: e instanceof Problem ? e.message : 'Answer interrupted. Retry your question.',
        retryable: true,
      });
    } finally {
      clearInterval(timer);
      streams.delete(key);
      out.end();
    }
  });
  app.post('/api/v1/chat/action', async (req) => {
    const r = base
      .extend({ action: z.enum(['pin', 'branch', 'stop', 'note', 'source']), id: uuid.optional() })
      .parse(req.body);
    const t = await openThread(req.headers.authorization, r.documentId);
    if (r.action === 'source') {
      const { data, error } = await t.client.storage.from('uploads').createSignedUrl(t.doc.storage_path, 180);
      if (error) throw error;
      return { url: data.signedUrl };
    }
    const id = uuid.parse(r.id);
    if (r.action === 'stop') {
      streams.get(t.scope.user_id + ':' + id)?.abort();
      return { ok: true };
    }
    if (!t.rows.some((m) => m.id === id)) throw new Problem(404, 'Message missing');
    if (r.action === 'note')
      await db
        .from('chat_messages')
        .update({ saved_as_note: true })
        .match(t.scope)
        .eq('id', id)
        .throwOnError();
    else
      await db
        .from('chat_sessions')
        .update(
          r.action === 'pin'
            ? { pinned_message_ids: t.pins.includes(id) ? t.pins.filter((i) => i !== id) : [...t.pins, id] }
            : { active_branch_leaf_id: id },
        )
        .eq('id', t.scope.session_id)
        .eq('user_id', t.scope.user_id)
        .throwOnError();
    return { ok: true };
  });
  app.post('/api/v1/audio-jobs', async (req) => {
    const r = base
      .extend({
        requestId: uuid,
        mode: z.enum(['quick_summary', 'podcast_duo', 'solo_explainer']),
        language,
        voice: z.enum(['Kore', 'Puck', 'Charon', 'Aoede']),
        pace: z.number().min(0.8).max(1.4),
      })
      .parse(req.body);
    const t = await openThread(req.headers.authorization, r.documentId);
    const { data, error } = await t.client.rpc('create_chat_audio', {
      p_session: t.scope.session_id,
      p_request: r.requestId,
      p_mode: r.mode,
      p_language: r.language,
      p_voice: r.voice,
      p_pace: r.pace,
    });
    if (error)
      throw new Problem(
        409,
        error.code === 'P0013'
          ? 'An audio job is already running.'
          : 'Could not queue audio. Check quota and document status.',
      );
    return { jobId: data };
  });
  app.post('/api/v1/chat/messages/:id/tts', async (req, reply) => {
    const { documentId } = base.parse(req.body);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const t = await openThread(req.headers.authorization, documentId);
    const m = t.rows.find((x) => x.id === id && x.role === 'assistant' && x.modality !== 'audio_card');
    if (!m) throw new Problem(404, 'Reply unavailable');
    const bucket = db.storage.from('audio'),
      path = t.scope.user_id + '/' + id + '/reply.mp3';
    const cached = await bucket.info(path);
    let durationSeconds = Number(cached.data?.metadata?.duration ?? 0);
    if (!cached.data) {
      const abort = new AbortController();
      reply.raw.on('close', () => abort.abort());
      const chunks = m.content.replace(/\[\d+\]/g, '').match(/[\s\S]{1,1200}(?:\s|$)|[\s\S]{1,1200}/gu) ?? [];
      const parts: Buffer[] = [];
      for (const chunk of chunks)
        parts.push(await speech(chunk, (m as any).reply_language ?? t.language, abort.signal));
      const pcm = Buffer.concat(parts);
      durationSeconds = pcm.length / 48000;
      const file = await encodeMp3(pcmToWav(pcm));
      const { error } = await bucket.upload(path, file.buffer, {
        contentType: 'audio/mpeg',
        upsert: true,
        metadata: { duration: durationSeconds },
      });
      if (error) throw error;
    }
    const { data, error } = await bucket.createSignedUrl(path, 600);
    if (error) throw error;
    return { audioUrl: data.signedUrl, durationSeconds };
  });
}

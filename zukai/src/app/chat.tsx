import { useCallback, useEffect, useRef, useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import * as Clipboard from 'expo-clipboard';
import { randomUUID } from 'expo-crypto';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  action,
  branch,
  historyFor,
  post,
  stream,
  type Citation,
  type Conversation,
  type Language,
  type Message,
} from '@/features/studio/api';
import { Button, Answer, SourceSheet, Countdown, back, s, Rail } from '@/features/studio/ui';
import { AudioCard, Configurator, Overview, ReplyPlayer, type Options } from '@/features/studio/AudioCards';
import { fetchTracksByDocumentId, type AudioTrackRow } from '@/features/tracks/api/tracksApi';
import { usePlaybackStore } from '@/features/playback/playbackStore';
import { useAuthStore } from '@/lib/authStore';

export default function DocChat() {
  const { id, title, ask } = useLocalSearchParams<{ id: string; title?: string; ask?: string }>();
  const uid = useAuthStore((v) => v.user?.id);
  const draftKey = 'chat:' + uid + ':' + id;
  const [t, set] = useState<Conversation>(),
    [lang, language] = useState<Language>('english');
  const [draft, write] = useState(''),
    [edit, editing] = useState<Message>(),
    [error, warn] = useState('');
  const [working, busy] = useState(false),
    [sending, sendState] = useState(false),
    [status, report] = useState('Opening document…');
  const [source, show] = useState<Citation>(),
    [sources, found] = useState<Citation[]>([]),
    [detail, expand] = useState(false);
  const [pause, cool] = useState(0),
    [meta, context] = useState(''),
    [config, configure] = useState(false);
  const [audio, overview] = useState(false),
    [tracks, library] = useState<AudioTrackRow[]>([]);
  const [play, speak] = useState<{ id: string; url: string }>();
  const active = useRef<{ id: string; abort: AbortController } | null>(null);
  const list = useRef<React.ComponentRef<typeof ScrollView>>(null),
    input = useRef<React.ComponentRef<typeof TextInput>>(null);
  const launch = useRef<{ key: string; id: string } | null>(null);
  const reload = useCallback(async () => {
    const result = await historyFor(id);
    set(result);
    return result;
  }, [id]);
  const stop = useCallback(() => {
    const turn = active.current;
    if (!turn) return;
    turn.abort.abort();
    void action(id, 'stop', turn.id).catch(() => {});
  }, [id]);
  useFocusEffect(
    useCallback(() => {
      let alive = true;
      void Promise.all([historyFor(id), AsyncStorage.getItem(draftKey)])
        .then(([thread, text]) => {
          if (!alive) return;
          set(thread);
          language(thread.language);
          write(ask ?? text ?? '');
          report('');
          warn('');
          void AsyncStorage.setItem(draftKey + ':session', thread.sessionId);
        })
        .catch(() => {
          if (alive) {
            report('');
            warn('Could not open chat. Check your connection and worker configuration.');
          }
        });
      return () => {
        alive = false;
        stop();
        speak(undefined);
      };
    }, [id, draftKey, ask, stop]),
  );
  useEffect(() => {
    if (!t?.sessionId || sending) return;
    void AsyncStorage.setItem(draftKey, draft).catch(() => {});
  }, [t?.sessionId, draft, draftKey, sending]);
  const rows = t ? branch(t.history, t.leaf) : [];
  const locked = working || sending;
  function change(text: string) {
    if (text === '/') {
      configure(true);
      return;
    }
    write(text);
  }
  const fail = (e: unknown) =>
    warn(e instanceof Error ? e.message : 'Connection interrupted. Please try again.');
  async function run(fn: () => Promise<void>) {
    if (locked) return;
    busy(true);
    warn('');
    try {
      await fn();
    } catch (e) {
      fail(e);
    } finally {
      busy(false);
    }
  }
  async function send(question = draft, original = edit) {
    question = question.trim();
    if (!t || locked || !question || active.current) return;
    const turn = { id: randomUUID(), abort: new AbortController() };
    active.current = turn;
    sendState(true);
    warn('');
    cool(0);
    found([]);
    report('Searching excerpts…');
    const parent = original ? original.parent_message_id : t.leaf;
    const user: Message = {
      id: turn.id,
      parent_message_id: parent,
      role: 'user',
      modality: 'text',
      content: question,
    };
    const history = [...t.history, user];
    set({ ...t, leaf: user.id, history });
    write('');
    editing(undefined);
    let reply = '',
      items: Citation[] = [];
    try {
      await AsyncStorage.setItem(draftKey, question);
      await stream(
        {
          documentId: id,
          sessionId: t.sessionId,
          language: lang,
          question,
          userMessageId: user.id,
          parentMessageId: parent,
          isEditBranch: !!original,
        },
        turn.abort.signal,
        (type, e) => {
          if (type === 'status') report(e.label + ' · ' + (e.elapsedMs / 1000).toFixed(1) + 's');
          if (type === 'context_meta')
            context(
              'Doc + ' +
                e.recentMessages +
                ' recent · ' +
                e.pinnedMessages +
                ' pinned · ' +
                e.trimmedCount +
                ' trimmed',
            );
          if (type === 'citations') {
            items = e.items;
            found(items);
          }
          if (type === 'quota_pause') cool(e.resumeAtEpochMs);
          if (type === 'token') {
            reply += e.delta;
            const msg: Message = {
              id: e.messageId,
              parent_message_id: user.id,
              role: 'assistant',
              content: reply,
              modality: 'text',
              citations: items,
            };
            set({ ...t, history: [...history, msg], leaf: msg.id });
          }
        },
      );
      await AsyncStorage.removeItem(draftKey);
    } catch (e) {
      write(question);
      if (turn.abort.signal.aborted) warn('Stopped. Your question is saved.');
      else fail(e);
    } finally {
      if (turn.abort.signal.aborted) await new Promise((r) => setTimeout(r, 350));
      await reload().catch(() => {});
      active.current = null;
      sendState(false);
      report('');
    }
  }
  async function generate(o: Options) {
    const key = JSON.stringify([id, lang, o]);
    if (launch.current?.key !== key) launch.current = { key, id: randomUUID() };
    await post('/audio-jobs', { documentId: id, language: lang, requestId: launch.current.id, ...o });
    await reload();
    configure(false);
    overview(false);
    launch.current = null;
  }
  function select(name: string, mid: string) {
    void run(async () => {
      await action(id, name, mid);
      await reload();
    });
  }
  const doc = t?.doc;
  const starters =
    doc?.starters?.length === 4
      ? doc.starters
      : [
          'Summarize ' + doc?.title,
          'Explain the first section',
          'Quiz me on ' + doc?.title,
          'Generate a Hinglish podcast',
        ];
  return (
    <SafeAreaView style={s.root}>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <View style={s.header}>
          <View style={s.row}>
            <Button label="‹ Back" press={back} />
            <View style={{ flex: 1 }}>
              <Text style={s.body} numberOfLines={1}>
                {doc?.title || title || 'Document'}
              </Text>
              <Text style={s.mono}>
                {doc?.format.toUpperCase()} · {doc?.pages || '—'} PAGES
              </Text>
            </View>
            <Button
              label={lang === 'english' ? 'EN' : 'HINGLISH'}
              disabled={locked}
              press={() => language(lang === 'english' ? 'hinglish' : 'english')}
            />
          </View>
          <Rail>
            <Button
              label="Audio overview"
              active={audio}
              disabled={locked}
              press={() =>
                void run(async () => {
                  library(await fetchTracksByDocumentId(id));
                  overview(true);
                })
              }
            />
            <Button label="Chat" active={!audio} press={() => overview(false)} />
            <Button
              label="Voice talk"
              disabled={locked || !t}
              press={() => router.push({ pathname: '/voice', params: { id, lang } } as any)}
            />
          </Rail>
        </View>
        <ScrollView
          ref={list}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={s.list}
          onContentSizeChange={() => {
            if (!audio) list.current?.scrollToEnd({ animated: false });
          }}
        >
          {audio &&
            tracks.map((track) => <Overview key={track.id} track={track} title={doc?.title ?? 'Overview'} />)}
          {audio && !tracks.length && <Text style={s.body}>Create your first audio overview below.</Text>}
          {!audio && t && !t.history.some((m) => m.role === 'user') && (
            <>
              <Text style={s.title}>Explore your document</Text>
              <Text style={s.mono}>Answers link back to the source passages.</Text>
              {starters.map((p, i) => (
                <Button
                  key={i}
                  label={p}
                  disabled={locked}
                  press={() => {
                    if (i === 3) {
                      language('hinglish');
                      configure(true);
                    } else void send(p);
                  }}
                />
              ))}
            </>
          )}
          {!audio &&
            t &&
            rows.map((m, index) => {
              const user = m.role === 'user',
                siblings = t.history.filter(
                  (x) => x.parent_message_id === m.parent_message_id && m.role === x.role,
                );
              const n = siblings.findIndex((x) => x.id === m.id);
              const parent = t.history.find((x) => x.id === m.parent_message_id);
              const pinned = t.pins.includes(m.id);
              function choose(i: number) {
                let leaf = siblings[i];
                const visited = new Set<string>();
                while (!visited.has(leaf.id)) {
                  visited.add(leaf.id);
                  const next = t!.history.filter((x) => x.parent_message_id === leaf.id).at(-1);
                  if (!next) break;
                  leaf = next;
                }
                select('branch', leaf.id);
              }
              if (m.attached_audio_job_id)
                return (
                  <AudioCard
                    key={m.id}
                    jobId={m.attached_audio_job_id}
                    title={t.doc.title}
                    onPlay={() => speak(undefined)}
                  />
                );
              return (
                <View key={m.id} style={[s.card, user && { marginLeft: 34, backgroundColor: '#19291F' }]}>
                  <Text style={s.mono}>
                    {user ? 'YOU' : 'ZUKAI'}
                    {m.modality === 'voice' ? ' · VOICE' : ''}
                    {m.is_interrupted ? ' · INTERRUPTED' : m.is_partial ? ' · PARTIAL' : ''}
                    {m.saved_as_note ? ' · SAVED' : ''}
                  </Text>
                  {sending && index === rows.length - 1 && (
                    <Pressable onPress={() => expand(!detail)}>
                      <Text style={s.mono}>
                        {status} {detail ? '−' : '+'}
                      </Text>
                      {detail &&
                        sources.map((c) => (
                          <Text key={c.n} style={s.mono}>
                            [{c.n}] {c.section_title || 'Excerpt'}{' '}
                            {c.page_number ? '· p.' + c.page_number : ''}
                          </Text>
                        ))}
                    </Pressable>
                  )}
                  {user ? (
                    <Text selectable style={s.body}>
                      {m.content}
                    </Text>
                  ) : (
                    <Answer text={m.content} items={m.citations ?? []} show={show} />
                  )}
                  {!sending && (
                    <Rail>
                      {user ? (
                        <Button
                          label="Edit & resubmit"
                          press={() => {
                            editing(m);
                            write(m.content);
                            input.current?.focus();
                          }}
                        />
                      ) : (
                        <>
                          {parent && <Button label="Retry" press={() => void send(parent.content, parent)} />}
                          <Button label="Copy" press={() => void Clipboard.setStringAsync(m.content)} />
                          <Button
                            label="Play aloud"
                            disabled={working}
                            press={() =>
                              void run(async () => {
                                const p = usePlaybackStore.getState();
                                if (p.isPlaying) await p.togglePlayPause();
                                const result = await post<{ audioUrl: string }>(
                                  '/chat/messages/' + m.id + '/tts',
                                  { documentId: id },
                                );
                                speak({ id: m.id, url: result.audioUrl });
                              })
                            }
                          />
                        </>
                      )}
                      <Button
                        label={pinned ? 'Pinned' : 'Pin'}
                        active={pinned}
                        press={() => select('pin', m.id)}
                      />
                    </Rail>
                  )}
                  {play?.id === m.id && (
                    <ReplyPlayer key={play.url} url={play.url} close={() => speak(undefined)} />
                  )}
                  {siblings.length > 1 && (
                    <View style={s.row}>
                      <Button label="‹" disabled={!n || locked} press={() => choose(n - 1)} />
                      <Text style={s.mono}>
                        {n + 1} / {siblings.length}
                      </Text>
                      <Button
                        label="›"
                        disabled={n === siblings.length - 1 || locked}
                        press={() => choose(n + 1)}
                      />
                    </View>
                  )}
                </View>
              );
            })}
          {config && (
            <Configurator
              language={lang}
              flip={language}
              close={() => configure(false)}
              start={(o) => void run(() => generate(o))}
              disabled={locked}
            />
          )}
        </ScrollView>
        <View style={{ padding: 12, gap: 6 }}>
          {!!error && <Text style={s.err}>{error}</Text>}
          {!t && (
            <Button
              label={status || 'Retry'}
              press={() =>
                void run(async () => {
                  await reload();
                  report('');
                })
              }
            />
          )}
          {!!pause && <Countdown until={pause} />}
          {working && <Text style={s.mono}>Working…</Text>}
          {!!t && !locked && !config && (
            <Rail>
              <Button label="Generate audio" press={() => configure(true)} />
              {!audio && (
                <>
                  <Button label="Quiz me" press={() => void send('Quiz me on this document')} />
                  <Button label="Key takeaways" press={() => void send('Summarize the key takeaways')} />
                </>
              )}
            </Rail>
          )}
          {!audio && !!meta && <Text style={s.mono}>{meta}</Text>}
          {!audio && !!t && (
            <View style={s.row}>
              <TextInput
                ref={input}
                multiline
                maxLength={4000}
                value={draft}
                onChangeText={change}
                editable={!locked}
                placeholder={edit ? 'Edit question' : 'Ask this document'}
                placeholderTextColor="#9AA0A6"
                style={[s.body, s.card, { flex: 1, maxHeight: 120 }]}
              />
              {sending ? (
                <Button label="Stop" danger press={stop} />
              ) : (
                <Button
                  label={edit ? 'Resubmit' : 'Send'}
                  active
                  disabled={working || !draft.trim()}
                  press={() => void send()}
                />
              )}
            </View>
          )}
        </View>
      </KeyboardAvoidingView>
      <SourceSheet
        citation={source}
        close={() => show(undefined)}
        ask={(q) => {
          change(q);
          input.current?.focus();
        }}
        id={id}
        format={doc?.format ?? 'PDF'}
      />
    </SafeAreaView>
  );
}

import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Image, Pressable, ScrollView, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import {
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioPlayer,
  useAudioStream,
} from 'expo-audio';
import { usePlaybackStore } from '@/features/playback/playbackStore';
import { connection, historyFor, type Citation, type Language } from '@/features/studio/api';
import { Framer, Vad, rms, unpack, type Eagerness } from '@/features/studio/voiceAudio';
import { Playout } from '@/features/studio/playout';
import { s, Button, Rail, Answer, SourceSheet, Countdown, green, amber, back } from '@/features/studio/ui';

type Settings = { manual: boolean; held: boolean; muted: boolean; mode: Eagerness; lang: Language };
export default function VoiceTalk() {
  const { id, lang, job, offset } = useLocalSearchParams<{
    id: string;
    lang?: Language;
    job?: string;
    offset?: string;
  }>();
  const [settings, change] = useState<Settings>({
    manual: false,
    held: false,
    muted: false,
    mode: 'normal',
    lang: lang ?? 'english',
  });
  const [label, status] = useState('CONNECTING'),
    [error, warn] = useState(''),
    [amp, level] = useState(0);
  const [title, name] = useState('Voice talk'),
    [format, setFormat] = useState('PDF'),
    [source, show] = useState<Citation>();
  const [caption, captions] = useState(true),
    [question, hear] = useState(''),
    [response, say] = useState(''),
    [items, cite] = useState<Citation[]>([]);
  const [saved, save] = useState(false),
    [message, complete] = useState(''),
    [interrupted, mark] = useState(false),
    [until, pause] = useState(0);
  const [attempt, retry] = useState(0);
  const controls = useRef(settings),
    socket = useRef<WebSocket | null>(null),
    enabled = useRef(false),
    seq = useRef(0);
  const vad = useRef(new Vad()),
    framer = useRef(new Framer()),
    player = useRef<Playout | null>(null);
  const pending = useRef(false),
    turn = useRef(''),
    lastLevel = useRef(0),
    ignore = useRef(false),
    hold = useRef(0);
  const scroll = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const inspecting = useRef(false);
  const hi = useAudioPlayer(require('../../assets/voice/quota_hi.mp3'));
  const en = useAudioPlayer(require('../../assets/voice/quota_en.mp3'));
  const transmit = useCallback((type: string, payload: object = {}) => {
    const ws = socket.current;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type, ...payload }));
  }, []);
  function update(next: Partial<Settings>) {
    controls.current = { ...controls.current, ...next };
    change(controls.current);
  }
  const { stream } = useAudioStream({
    sampleRate: 16000,
    channels: 1,
    encoding: 'int16',
    onBuffer: (b) => {
      const ws = socket.current,
        ctl = controls.current;
      if (
        !enabled.current ||
        !ws ||
        ws.readyState !== WebSocket.OPEN ||
        inspecting.current ||
        ctl.muted ||
        Date.now() < hold.current
      )
        return;
      framer.current.push(b.data, b.sampleRate, b.channels, (pcm) => {
        const playing = !!player.current?.active;
        if (!playing && Date.now() - lastLevel.current > 55) {
          lastLevel.current = Date.now();
          const value = Math.min(1, rms(pcm) * 8);
          level((a) => a * 0.6 + value * 0.4);
        }
        vad.current.frame(
          pcm,
          playing,
          ctl.manual,
          ctl.held,
          ctl.mode,
          (frame) => ws.send(frame.buffer as ArrayBuffer),
          () => {
            if (playing || pending.current) {
              const playbackOffsetMs = player.current?.offset ?? 0;
              player.current?.flush();
              seq.current++;
              ignore.current = true;
              mark(true);
              transmit('barge_in', { interruptedAssistantTurnId: turn.current, playbackOffsetMs });
            } else mark(false);
            pending.current = false;
            status('LISTENING');
            warn('');
            hear('');
            say('');
            cite([]);
            complete('');
            save(false);
          },
          () => {
            pending.current = true;
            status('TRANSCRIBING');
            transmit('speech_end', { turnId: turn.current });
          },
        );
      });
    },
  });
  const close = useCallback(() => {
    enabled.current = false;
    controls.current.held = false;
    try {
      stream.stop();
    } catch {}
    player.current?.flush();
    vad.current.reset();
    transmit('session_end');
    const ws = socket.current;
    socket.current = null;
    if (ws) setTimeout(() => ws.close(), 1000);
    void setAudioModeAsync({
      allowsRecording: false,
      shouldPlayInBackground: true,
      interruptionMode: 'mixWithOthers',
    }).catch(() => {});
  }, [stream, transmit]);
  useFocusEffect(
    useCallback(() => {
      let alive = true;
      async function start() {
        status(attempt ? 'RECONNECTING' : 'CONNECTING');
        warn('');
        pause(0);
        hold.current = 0;
        seq.current = 0;
        ignore.current = false;
        pending.current = false;
        const p = usePlaybackStore.getState();
        if (p.isPlaying) await p.togglePlayPause();
        const permission = await requestRecordingPermissionsAsync();
        if (!permission.granted) throw new Error('Allow microphone access in Settings to start voice talk.');
        const [thread, auth] = await Promise.all([historyFor(id), connection()]);
        if (!alive) return;
        name(thread.doc.title);
        setFormat(thread.doc.format);
        if (!lang) {
          controls.current.lang = thread.language;
          change({ ...controls.current });
        }
        await setAudioModeAsync({
          playsInSilentMode: true,
          allowsRecording: true,
          shouldPlayInBackground: false,
          interruptionMode: 'doNotMix',
        });
        if (!alive) return;
        player.current = new Playout(
          (value) => level((a) => a * 0.45 + value * 0.55),
          () => warn('Could not play this reply.'),
        );
        const url =
          auth.root.replace(/^http/, 'ws') +
          '/voice/session?docId=' +
          encodeURIComponent(id) +
          '&sessionId=' +
          thread.sessionId;
        const NativeSocket = WebSocket as unknown as new (
          url: string,
          protocols: null,
          options: { headers: Record<string, string> },
        ) => WebSocket;
        const ws = new NativeSocket(url, null, { headers: { Authorization: auth.headers.Authorization } });
        socket.current = ws;
        ws.binaryType = 'arraybuffer';
        ws.onopen = () => {
          if (!alive) {
            ws.close();
            return;
          }
          const c = controls.current;
          transmit('session_start', {
            documentId: id,
            sessionId: thread.sessionId,
            language: c.lang,
            turnEagerness: c.mode,
            pttEnabled: c.manual,
          });
          if (job)
            transmit('interrupt_audio_overview', { audioJobId: job, offsetSeconds: Number(offset) || 0 });
        };
        ws.onmessage = (e) => {
          if (!alive || socket.current !== ws) return;
          if (typeof e.data !== 'string') {
            const pcm = unpack(e.data, seq.current);
            if (pcm && !ignore.current) player.current?.enqueue(pcm);
            return;
          }
          const m = JSON.parse(e.data);
          if (m.type === 'barge_in_ack') {
            ignore.current = m.sequence !== seq.current;
            return;
          }
          if (ignore.current) return;
          if (m.turnId) turn.current = m.turnId;
          switch (m.type) {
            case 'status':
              status(m.label);
              if (m.state === 'SPEAKING') {
                pause(0);
                hold.current = 0;
              }
              if (m.state === 'LISTENING') {
                pause(0);
                hold.current = 0;
                pending.current = false;
                if (!enabled.current) {
                  enabled.current = true;
                  void stream
                    .start()
                    .then(() => {
                      if (!alive || !enabled.current) stream.stop();
                    })
                    .catch(() => {
                      close();
                      warn('Microphone unavailable.');
                      status('DISCONNECTED');
                    });
                }
              }
              break;
            case 'stt_partial':
            case 'stt_final':
              hear(m.text);
              break;
            case 'assistant_delta':
              say((prev) => prev + m.text);
              break;
            case 'citations':
              cite(m.items);
              break;
            case 'filler_cue':
              status(m.text);
              break;
            case 'quota_paused':
              pause(m.resumeAtEpochMs);
              hold.current = m.resumeAtEpochMs;
              vad.current.reset();
              status('QUOTA PAUSED');
              {
                const notice = controls.current.lang === 'hinglish' ? hi : en;
                void notice
                  .seekTo(0)
                  .then(() => notice.play())
                  .catch(() => {});
              }
              break;
            case 'turn_complete':
              complete(m.messageId);
              break;
            case 'note_saved':
              save(true);
              break;
            case 'error':
              warn(m.message);
              break;
          }
        };
        ws.onerror = () => {
          if (alive) warn('Voice connection failed. Check your network and worker configuration.');
        };
        ws.onclose = () => {
          if (alive && socket.current === ws) {
            close();
            status('DISCONNECTED');
          }
        };
      }
      void start().catch((e) => {
        if (alive) {
          warn(e.message);
          status('DISCONNECTED');
        }
      });
      const sub = AppState.addEventListener('change', (next) => {
        if (next === 'background') {
          alive = false;
          close();
          status('DISCONNECTED');
        }
      });
      return () => {
        alive = false;
        sub.remove();
        close();
      };
    }, [id, job, offset, lang, attempt, close, hi, en, stream, transmit]),
  );
  useEffect(() => {
    inspecting.current = !!source;
    if (source) {
      vad.current.reset();
      transmit('discard_speech');
    }
  }, [source, transmit]);
  const leave = (ask?: string) => {
    close();
    if (!ask && lang && router.canGoBack()) router.back();
    else router.replace({ pathname: '/chat', params: { id, ...(ask ? { ask } : {}) } } as any);
  };
  const disconnected = label === 'DISCONNECTED';
  return (
    <SafeAreaView style={[s.root, { padding: 16, gap: 12 }]}>
      <View style={s.row}>
        <Button
          label="‹ End"
          press={() => {
            close();
            back();
          }}
        />
        <Text numberOfLines={1} style={[s.body, { flex: 1 }]}>
          {title}
        </Text>
        <Button label={caption ? 'CC on' : 'CC off'} active={caption} press={() => captions(!caption)} />
      </View>
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
        <View style={{ width: '100%', maxWidth: 330, height: '78%' }}>
          <Image
            source={require('../../assets/mascot/headphones_768.png')}
            style={{ width: '100%', height: '100%' }}
            resizeMode="contain"
          />
          <View
            style={{
              position: 'absolute',
              top: '46%',
              height: 36,
              left: 0,
              right: 0,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 3,
            }}
          >
            {Array.from({ length: 17 }, (_, i) => (
              <View
                key={i}
                style={{
                  backgroundColor: until ? amber : green,
                  width: 3,
                  borderRadius: 3,
                  height: 3 + (settings.muted ? 0 : amp * 32 * Math.abs(Math.cos(i * 0.8 + amp * 3))),
                }}
              />
            ))}
          </View>
        </View>
        {until ? (
          <Countdown until={until} job />
        ) : (
          <Text style={[s.mono, { color: green }]}>
            {settings.muted
              ? 'MUTED'
              : settings.manual && !settings.held && label === 'LISTENING'
                ? 'HOLD TO TALK'
                : label}
          </Text>
        )}
      </View>
      {!!error && <Text style={s.err}>{error}</Text>}
      {caption && (
        <ScrollView
          ref={scroll}
          style={{ maxHeight: 165, flexGrow: 0 }}
          contentContainerStyle={s.card}
          onContentSizeChange={() => scroll.current?.scrollToEnd()}
        >
          {interrupted && <Text style={s.mono}>Interrupted</Text>}
          <Text style={s.mono}>{question || 'Ask a question about this document.'}</Text>
          {!!response && <Answer text={response} items={items} show={show} />}
        </ScrollView>
      )}
      {disconnected ? (
        <Button label="Reconnect" active press={() => retry((v) => v + 1)} />
      ) : (
        <>
          <Rail>
            <Button
              label={settings.muted ? 'Unmute' : 'Mute'}
              press={() => {
                if (!settings.muted && vad.current.active) {
                  vad.current.reset();
                  transmit('discard_speech');
                }
                update({ muted: !settings.muted, held: false });
                level(0);
              }}
            />
            <Button
              label="Push to talk"
              active={settings.manual}
              press={() => {
                if (vad.current.active) {
                  vad.current.reset();
                  transmit('discard_speech');
                }
                update({ manual: !settings.manual, held: false });
              }}
            />
            <Button
              label={settings.lang === 'english' ? 'EN' : 'HINGLISH'}
              press={() => {
                const language = settings.lang === 'english' ? 'hinglish' : 'english';
                update({ lang: language });
                transmit('set_language', { language });
              }}
            />
          </Rail>
          {settings.manual && (
            <Pressable
              accessibilityRole="button"
              style={[s.btn, { backgroundColor: settings.held ? green : '#243C2A' }]}
              disabled={settings.muted}
              onPressIn={() => update({ held: true })}
              onPressOut={() => update({ held: false })}
            >
              <Text style={s.body}>Hold to speak</Text>
            </Pressable>
          )}
          <Rail>
            {(['eager', 'normal', 'patient'] as Eagerness[]).map((mode) => (
              <Button
                key={mode}
                label={mode}
                active={settings.mode === mode}
                press={() => {
                  update({ mode });
                  transmit('set_turn_eagerness', { eagerness: mode });
                }}
              />
            ))}
          </Rail>
        </>
      )}
      <View style={[s.row, { justifyContent: 'space-between' }]}>
        <Button
          label={saved ? 'Saved' : 'Save note'}
          disabled={!message || saved || disconnected}
          press={() => transmit('save_turn_as_note', { messageId: message })}
        />
        <Button
          danger
          label="End session"
          press={() => {
            close();
            back();
          }}
        />
        <Button label="Chat" press={() => leave()} />
      </View>
      <SourceSheet citation={source} close={() => show(undefined)} id={id} format={format} ask={leave} />
    </SafeAreaView>
  );
}

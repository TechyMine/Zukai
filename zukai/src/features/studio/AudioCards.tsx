import { useEffect, useState } from 'react';
import { View, Text, ActivityIndicator } from 'react-native';
import { router } from 'expo-router';
import { useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';
import { Waveform } from '@/components/Waveform';
import { usePlaybackStore } from '@/features/playback/playbackStore';
import { fetchTrackByJobId, type AudioTrackRow } from '@/features/tracks/api/tracksApi';
import { fetchJobById, type AudioJobRow } from '@/features/jobs/api/jobsApi';
import { supabase } from '@/lib/supabase';
import { Button, Rail, s, Countdown, green, clock } from './ui';
import type { Language } from './api';

export type Options = { mode: string; voice: string; pace: number };
export function Configurator({
  language,
  flip,
  close,
  start,
  disabled,
}: {
  language: Language;
  flip: (l: Language) => void;
  close: () => void;
  start: (o: Options) => void;
  disabled: boolean;
}) {
  const [mode, setMode] = useState('solo_explainer'),
    [voice, setVoice] = useState('Puck'),
    [pace, setPace] = useState(1);
  const [width, setWidth] = useState(1);
  const slide = (x: number) => setPace(Math.max(8, Math.min(14, 8 + Math.round((6 * x) / width))) / 10);
  return (
    <View style={s.card}>
      <View style={s.row}>
        <Text style={[s.title, { flex: 1 }]}>Audio overview</Text>
        <Button label="Close" press={close} />
      </View>
      <Rail>
        {[
          ['podcast_duo', '2-host podcast'],
          ['solo_explainer', 'Solo explainer'],
          ['quick_summary', '2-min brief'],
        ].map(([m, label]) => (
          <Button key={m} active={mode === m} label={label} press={() => setMode(m)} />
        ))}
      </Rail>
      <Rail>
        {(['english', 'hinglish'] as const).map((l) => (
          <Button key={l} active={language === l} label={l.toUpperCase()} press={() => flip(l)} />
        ))}
      </Rail>
      <Rail>
        {['Puck', 'Kore', 'Aoede', 'Charon'].map((v) => (
          <Button key={v} active={voice === v} label={v} press={() => setVoice(v)} />
        ))}
      </Rail>
      <View style={s.row}>
        <Text style={s.mono}>Pace {pace.toFixed(1)}×</Text>
        <View
          accessibilityRole="adjustable"
          accessibilityValue={{ min: 8, max: 14, now: pace * 10 }}
          accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
          onAccessibilityAction={(e) =>
            setPace(
              Math.min(
                14,
                Math.max(8, Math.round(pace * 10) + (e.nativeEvent.actionName === 'increment' ? 1 : -1)),
              ) / 10,
            )
          }
          style={{ flex: 1, height: 48, justifyContent: 'center' }}
          onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
          onStartShouldSetResponder={() => true}
          onResponderGrant={(e) => slide(e.nativeEvent.locationX)}
          onResponderMove={(e) => slide(e.nativeEvent.locationX)}
        >
          <View pointerEvents="none" style={{ backgroundColor: '#34393D', height: 5, borderRadius: 4 }}>
            <View
              style={{ width: ((width - 12) * (pace - 0.8)) / 0.6 + 6, height: 5, backgroundColor: green }}
            />
            <View
              style={{
                position: 'absolute',
                left: ((width - 12) * (pace - 0.8)) / 0.6,
                top: -4,
                width: 13,
                height: 13,
                borderRadius: 7,
                backgroundColor: green,
              }}
            />
          </View>
        </View>
      </View>
      <Button
        label="Start generation"
        active
        disabled={disabled}
        press={() => start({ mode, voice, pace })}
      />
    </View>
  );
}

export function Overview({
  track,
  title,
  onPlay,
}: {
  track: AudioTrackRow;
  title: string;
  onPlay?: () => void;
}) {
  const player = usePlaybackStore();
  const current = player.activeTrack?.id === track.id;
  const playing = current && player.isPlaying;
  const pos = current ? player.positionMs / 1000 : 0;
  const ensure = async () => {
    onPlay?.();
    if (!current) await player.playTrack(track, title);
  };
  return (
    <View style={s.card}>
      <Text style={s.mono}>
        AUDIO OVERVIEW {clock(pos)} / {clock(track.duration_seconds)}
      </Text>
      <Waveform
        active={playing}
        color={green}
        height={48}
        peaks={track.waveform_peaks}
        progress={pos / track.duration_seconds}
        onSeek={async (f) => {
          await ensure();
          await usePlaybackStore.getState().seekTo(f * track.duration_seconds * 1000);
        }}
      />
      <Rail>
        <Button
          active
          label={playing ? 'Pause' : 'Play'}
          press={() => {
            if (current) {
              onPlay?.();
              void player.togglePlayPause();
            } else void ensure();
          }}
        />
        <Button
          label={player.speed + '×'}
          press={() => {
            const rates = [1, 1.25, 1.5, 2];
            void player.setSpeed(rates[(rates.indexOf(player.speed) + 1) % rates.length]);
          }}
        />
        <Button
          label="Open full studio"
          press={async () => {
            await ensure();
            router.push('/player');
          }}
        />
      </Rail>
    </View>
  );
}
export function AudioCard({ jobId, title, onPlay }: { jobId: string; title: string; onPlay: () => void }) {
  const [job, setJob] = useState<AudioJobRow | null>(null),
    [track, setTrack] = useState<AudioTrackRow | null>(null),
    [error, setError] = useState(false);
  const [chunks, setChunks] = useState('');
  useEffect(() => {
    let alive = true;
    async function refresh() {
      try {
        const row = await fetchJobById(jobId);
        if (!alive) return;
        setJob(row);
        setError(!row);
        if (row?.status === 'ready') {
          const result = await fetchTrackByJobId(jobId);
          if (alive) setTrack(result);
        }
      } catch {
        if (alive) setError(true);
      }
    }
    void refresh();
    const channel = supabase
      .channel('chat-audio-' + jobId)
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'audio_jobs', filter: 'id=eq.' + jobId },
        () => void refresh(),
      )
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'generation_jobs', filter: 'audio_job_id=eq.' + jobId },
        ({ new: r }) => {
          if (alive && r.total_chunks) setChunks('Chunk ' + r.completed_chunks + '/' + r.total_chunks);
        },
      )
      .subscribe();
    const poll = setInterval(refresh, 10000);
    return () => {
      alive = false;
      clearInterval(poll);
      void supabase.removeChannel(channel);
    };
  }, [jobId]);
  if (track) return <Overview track={track} title={title} onPlay={onPlay} />;
  return (
    <View style={s.card}>
      <Text style={s.mono}>
        AUDIO OVERVIEW {job?.progress ?? 0}% {chunks}
      </Text>
      <View style={{ height: 5, backgroundColor: '#34393D' }}>
        <View
          style={{ width: ((job?.progress ?? 0) + '%') as `${number}%`, height: 5, backgroundColor: green }}
        />
      </View>
      <Text style={s.body}>
        {error ? 'Reconnecting…' : job?.error_message || job?.current_step || 'Queued'}
      </Text>
      {job?.resume_at && <Countdown job until={Date.parse(job.resume_at)} />}
    </View>
  );
}

export function ReplyPlayer({ url, close }: { url: string; close: () => void }) {
  const player = useAudioPlayer(url, { updateInterval: 150 });
  const state = useAudioPlayerStatus(player);
  useEffect(() => {
    player.play();
  }, [player]);
  return (
    <View style={s.card}>
      <Waveform
        height={42}
        active={state.playing}
        progress={state.currentTime / (state.duration || 1)}
        color={green}
        onSeek={(f) => void player.seekTo(f * state.duration)}
      />

      <Rail>
        {!state.isLoaded ? (
          <ActivityIndicator color={green} />
        ) : (
          <Button
            label={state.playing ? 'Pause' : 'Play'}
            press={() => (state.playing ? player.pause() : player.play())}
          />
        )}
        <Text style={s.mono}>
          {clock(state.currentTime)} / {clock(state.duration)}
        </Text>
        <Button label="Close" press={close} />
      </Rail>
    </View>
  );
}

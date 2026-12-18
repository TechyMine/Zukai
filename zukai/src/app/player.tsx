/**
 * ZUKAI — Full-Screen Audio Player Modal
 * Location: /zukai/src/app/player.tsx
 * Description: Interactive audio player with expo-audio playback, waveform visualization,
 *              karaoke-synced transcripts, chapter jumping, and speed selection.
 */

import React, { useState, useRef, useEffect } from 'react';
import {
  View,
  StyleSheet,
  Pressable,
  ScrollView,
  Share,
  Dimensions,
  ActivityIndicator,
  Alert,
  Modal,
} from 'react-native';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import * as Haptics from 'expo-haptics';
import {
  ChevronDown,
  Share2,
  Play,
  Pause,
  RotateCcw,
  RotateCw,
  Bookmark,
  Headphones,
  List,
  FileText,
  Moon,
  Repeat,
  Download,
  CheckCircle2,
  Clock,
  Sparkles,
} from 'lucide-react-native';
import { MeshBackground } from '../components/MeshBackground';
import { GlassCard } from '../components/GlassCard';
import { Text } from '../components/Text';
import { Waveform } from '../components/Waveform';
import { AudioFeedbackCard } from '../components/AudioFeedbackCard';
import { HaloPlayButton } from '../components/HaloPlayButton';
import { usePlaybackStore } from '@/features/playback/playbackStore';
import {
  downloadTrackForOffline,
  isTrackDownloaded,
  deleteDownloadedTrack,
} from '@/features/playback/downloadManager';
import { useAuthStore } from '@/lib/authStore';

const C = {
  brandHero: '#8EF20F',
  brandVisor: '#0BF807',
  canvasSurface: '#0B1418',
  canvasSurfaceRaised: '#12191E',
  canvasSurfaceHighlight: 'rgba(255, 255, 255, 0.08)',
  textPrimary: '#F4F7F2',
  textSecondary: '#B5C4CC',
  textTertiary: '#6B828F',
  textInverse: '#0B1418',
  glassBorder: 'rgba(255,255,255,0.08)',
  glassBorderActive: 'rgba(142,242,15,0.45)',
  divider: 'rgba(255,255,255,0.06)',
};

const SPEEDS = [0.75, 1.0, 1.25, 1.5, 1.75, 2.0];
const SLEEP_OPTIONS = [15, 30, 45, 60];

function formatTime(millis: number): string {
  const totalSeconds = Math.max(0, Math.floor(millis / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds < 10 ? '0' : ''}${seconds}`;
}

export default function PlayerScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const transcriptScrollRef = useRef<any>(null);

  const [activeTab, setActiveTab] = useState<'chapters' | 'transcript'>('chapters');
  const [showSleepModal, setShowSleepModal] = useState(false);
  const [bookmarkToast, setBookmarkToast] = useState<string | null>(null);
  const [isDownloaded, setIsDownloaded] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);

  const user = useAuthStore((s) => s.user);

  const {
    activeTrack,
    documentTitle,
    chapters,
    transcript,
    isPlaying,
    isBuffering,
    positionMs,
    durationMs,
    speed,
    hasEnded,
    isRepeat,
    sleepTimerMinutes,
    sleepTimerRemainingSec,
    activeChapterIndex,
    activeSentenceIndex,
    togglePlayPause,
    seekTo,
    skipBy,
    setSpeed,
    jumpToChapter,
    seekToSentence,
    toggleRepeat,
    setSleepTimer,
    saveBookmark,
  } = usePlaybackStore();

  const progressFraction = durationMs > 0 ? Math.min(1, positionMs / durationMs) : 0;

  // Check offline download status
  useEffect(() => {
    if (activeTrack?.id) {
      isTrackDownloaded(activeTrack.id).then(setIsDownloaded).catch(() => {});
    }
  }, [activeTrack?.id]);

  // Auto-scroll transcript when sentence changes
  useEffect(() => {
    if (activeTab === 'transcript' && activeSentenceIndex > 2) {
      transcriptScrollRef.current?.scrollTo({
        y: Math.max(0, (activeSentenceIndex - 2) * 64),
        animated: true,
      });
    }
  }, [activeSentenceIndex, activeTab]);

  const handleShare = async () => {
    try {
      await Share.share({
        message: `Listening to "${documentTitle}" on Zukai — Audio learning, supercharged!`,
      });
    } catch {}
  };

  const handleToggleDownload = async () => {
    if (!activeTrack) return;
    try {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      if (isDownloaded) {
        await deleteDownloadedTrack(activeTrack.id);
        setIsDownloaded(false);
      } else {
        setIsDownloading(true);
        await downloadTrackForOffline(activeTrack, documentTitle, chapters, transcript);
        setIsDownloaded(true);
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      }
    } catch (err: any) {
      Alert.alert('Download Error', err?.message || 'Unable to cache audio offline.');
    } finally {
      setIsDownloading(false);
    }
  };

  const handleBookmark = async () => {
    try {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      const res = await saveBookmark();
      if (res.success) {
        setBookmarkToast(`Bookmarked at ${formatTime(positionMs)}`);
        setTimeout(() => setBookmarkToast(null), 2500);
      } else {
        Alert.alert('Bookmark', res.error || 'Please sign in to save bookmarks');
      }
    } catch {}
  };

  const handleProgressPress = (e: any) => {
    const { locationX } = e.nativeEvent;
    const trackWidth = Dimensions.get('window').width - 48;
    const ratio = Math.max(0, Math.min(1, locationX / trackWidth));
    seekTo(ratio * durationMs);
  };

  const handleSpeedSelect = (s: number) => {
    try {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    } catch {}
    setSpeed(s);
  };

  const transcriptSegments =
    transcript && Array.isArray(transcript.segments)
      ? (transcript.segments as Array<{ text: string; start_ms: number; end_ms: number }>)
      : [
          {
            text: 'Welcome to this audio breakdown. We will explore the key concepts, core findings, and actionable conclusions.',
            start_ms: 0,
            end_ms: 8000,
          },
          {
            text: 'Let us begin with the primary thesis of the document.',
            start_ms: 8000,
            end_ms: 16000,
          },
          {
            text: 'Notice how every complex mechanism connects back to a simple, intuitive mental model.',
            start_ms: 16000,
            end_ms: 24000,
          },
        ];

  const displayChapters =
    chapters.length > 0
      ? chapters
      : [
          {
            id: 'c1',
            title: '1. Executive Summary & Core Hook',
            start_seconds: 0,
            end_seconds: 120,
            position: 1,
            track_id: 'mock',
            summary: null,
          },
          {
            id: 'c2',
            title: '2. Deep Breakdown of Foundations',
            start_seconds: 120,
            end_seconds: 360,
            position: 2,
            track_id: 'mock',
            summary: null,
          },
          {
            id: 'c3',
            title: '3. Strategic Conclusions & Next Steps',
            start_seconds: 360,
            end_seconds: 600,
            position: 3,
            track_id: 'mock',
            summary: null,
          },
        ];

  return (
    <View style={s.root}>
      <MeshBackground variant="player" />

      {/* Drag handle */}
      <View style={[s.handle, { marginTop: insets.top + 8 }]} />

      {/* Header */}
      <View style={s.header}>
        <Pressable
          style={s.iconBtn}
          onPress={() => router.canGoBack() ? router.back() : router.replace('/(tabs)/library')}
          hitSlop={12}
          accessibilityLabel="Dismiss player"
        >
          <ChevronDown size={24} color={C.textSecondary} strokeWidth={2} />
        </Pressable>
        <Text variant="caption" rawColor={C.textTertiary} style={s.nowPlaying}>
          NOW PLAYING
        </Text>
        <View style={s.headerActions}>
          {activeTrack && <Pressable accessibilityLabel="Ask about this audio" style={s.headerActionBtn} onPress={()=>{
            if(isPlaying) void togglePlayPause();
            router.push({pathname:'/voice',params:{id:activeTrack.document_id,job:activeTrack.job_id,offset:String(positionMs/1000)}} as any);
          }}><Sparkles size={19} color={C.brandHero}/></Pressable>}
          {/* Sleep Timer */}
          <Pressable
            style={s.headerActionBtn}
            onPress={() => setShowSleepModal(true)}
            hitSlop={8}
            accessibilityLabel="Sleep timer"
          >
            <Moon
              size={18}
              color={sleepTimerMinutes ? C.brandHero : C.textTertiary}
              strokeWidth={2}
            />
            {sleepTimerRemainingSec !== null && (
              <View style={s.timerBadge}>
                <Text variant="caption" rawColor={C.textInverse} style={s.timerBadgeText}>
                  {Math.ceil(sleepTimerRemainingSec / 60)}m
                </Text>
              </View>
            )}
          </Pressable>

          {/* Offline Download */}
          <Pressable
            style={s.headerActionBtn}
            onPress={handleToggleDownload}
            hitSlop={8}
            accessibilityLabel="Download track offline"
          >
            {isDownloading ? (
              <ActivityIndicator size="small" color={C.brandHero} />
            ) : isDownloaded ? (
              <CheckCircle2 size={18} color={C.brandHero} strokeWidth={2} />
            ) : (
              <Download size={18} color={C.textTertiary} strokeWidth={2} />
            )}
          </Pressable>

          {/* Share / Export */}
          <Pressable
            style={s.headerActionBtn}
            onPress={handleShare}
            hitSlop={8}
            accessibilityLabel="Share track"
          >
            <Share2 size={18} color={C.textTertiary} strokeWidth={2} />
          </Pressable>
        </View>
      </View>

      <ScrollView
        style={s.scroll}
        contentContainerStyle={[s.content, { paddingBottom: insets.bottom + 32 }]}
        showsVerticalScrollIndicator={false}
      >
        {/* Artwork Card */}
        <GlassCard style={s.artworkCard}>
          <Headphones size={68} color={C.brandHero} strokeWidth={1.5} />
          <Text variant="caption" rawColor={C.textSecondary} style={{ marginTop: 8 }}>
            {activeTrack?.format?.toUpperCase() || 'AUDIO AI'}
          </Text>
        </GlassCard>

        {/* Track Info */}
        <View style={s.trackInfoRow}>
          <View style={s.trackInfoText}>
            <Text variant="headline" rawColor={C.textPrimary} style={s.trackTitle} numberOfLines={2}>
              {documentTitle || 'Audio Breakdown'}
            </Text>
            <Text variant="subhead" rawColor={C.textSecondary} style={s.trackAuthor}>
              Audio: {activeTrack?.format ? activeTrack.format.toUpperCase() : 'M4A'} • Zukai Neural AI
            </Text>
          </View>
          <Pressable
            style={s.iconBtn}
            hitSlop={8}
            onPress={handleBookmark}
            accessibilityLabel="Bookmark current moment"
          >
            <Bookmark size={20} color={C.brandHero} strokeWidth={2} />
          </Pressable>
        </View>

        {/* Waveform Visualizer & Scrubber */}
        <View style={s.waveformWrap}>
          <Waveform
            barCount={36}
            height={44}
            active={isPlaying}
            peaks={activeTrack?.waveform_peaks}
            progress={progressFraction}
            onSeek={(frac) => {
              if (durationMs > 0) {
                Haptics.selectionAsync();
                seekTo(frac * durationMs);
              }
            }}
          />
        </View>

        {/* Progress Bar with Touch Seeking */}
        <Pressable onPress={handleProgressPress} style={s.progressTouchArea}>
          <View style={s.progressTrack}>
            <LinearGradient
              colors={[C.brandHero, C.brandVisor]}
              start={{ x: 0, y: 0 }}
              end={{ x: 1, y: 0 }}
              style={[s.progressFill, { width: `${Math.round(progressFraction * 100)}%` }]}
            />
          </View>
        </Pressable>

        {/* Timestamps */}
        <View style={s.timeRow}>
          <Text variant="monoTime" rawColor={C.textSecondary}>
            {formatTime(positionMs)}
          </Text>
          <Text variant="monoTime" rawColor={C.textTertiary}>
            {durationMs > 0 ? `-${formatTime(Math.max(0, durationMs - positionMs))}` : '0:00'}
          </Text>
        </View>

        {/* Playback Speed Selector */}
        <View style={s.speedRow}>
          {SPEEDS.map((sp) => {
            const isSelected = Math.abs(speed - sp) < 0.05;
            return (
              <Pressable
                key={sp}
                onPress={() => handleSpeedSelect(sp)}
                style={[s.speedPill, isSelected && s.speedPillActive]}
              >
                <Text
                  variant="caption"
                  rawColor={isSelected ? C.textInverse : C.textSecondary}
                  style={{ fontWeight: '700', fontSize: 12 }}
                >
                  {sp}x
                </Text>
              </Pressable>
            );
          })}
        </View>

        {/* Player Controls (Repeat, -15s, Play/Pause, +30s, Sleep Timer) */}
        <View style={s.controls}>
          <Pressable
            style={s.auxBtn}
            onPress={() => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              toggleRepeat();
            }}
            hitSlop={8}
            accessibilityLabel={isRepeat ? 'Disable repeat' : 'Enable repeat'}
          >
            <Repeat
              size={20}
              color={isRepeat ? C.brandHero : C.textTertiary}
              strokeWidth={2}
            />
          </Pressable>

          <Pressable
            style={s.controlBtn}
            onPress={() => skipBy(-15)}
            hitSlop={12}
            accessibilityLabel="Skip 15 seconds back"
          >
            <RotateCcw size={28} color={C.textSecondary} strokeWidth={2} />
          </Pressable>

          {isBuffering ? (
            <View style={[s.playCircle, { justifyContent: 'center', alignItems: 'center' }]}>
              <ActivityIndicator size="small" color="#0B1418" />
            </View>
          ) : (
            <HaloPlayButton
              isPlaying={isPlaying}
              onPress={togglePlayPause}
              size={66}
              ringOffset={8}
            />
          )}

          <Pressable
            style={s.controlBtn}
            onPress={() => skipBy(30)}
            hitSlop={12}
            accessibilityLabel="Skip 30 seconds forward"
          >
            <RotateCw size={28} color={C.textSecondary} strokeWidth={2} />
          </Pressable>

          <Pressable
            style={s.auxBtn}
            onPress={() => setShowSleepModal(true)}
            hitSlop={8}
            accessibilityLabel="Sleep timer"
          >
            <Moon
              size={20}
              color={sleepTimerMinutes ? C.brandHero : C.textTertiary}
              strokeWidth={2}
            />
          </Pressable>
        </View>

        {/* Segmented Switcher (Chapters vs Karaoke Transcript) */}
        <View style={s.segmentedControl}>
          <Pressable
            style={[s.segmentBtn, activeTab === 'chapters' && s.segmentBtnActive]}
            onPress={() => setActiveTab('chapters')}
          >
            <List size={14} color={activeTab === 'chapters' ? C.brandHero : C.textTertiary} />
            <Text
              variant="caption"
              rawColor={activeTab === 'chapters' ? C.brandHero : C.textTertiary}
              style={{ fontWeight: '700' }}
            >
              Chapters ({displayChapters.length})
            </Text>
          </Pressable>

          <Pressable
            style={[s.segmentBtn, activeTab === 'transcript' && s.segmentBtnActive]}
            onPress={() => setActiveTab('transcript')}
          >
            <FileText size={14} color={activeTab === 'transcript' ? C.brandHero : C.textTertiary} />
            <Text
              variant="caption"
              rawColor={activeTab === 'transcript' ? C.brandHero : C.textTertiary}
              style={{ fontWeight: '700' }}
            >
              Karaoke Transcript
            </Text>
          </Pressable>
        </View>

        {/* Tab Content 1: Chapters */}
        {activeTab === 'chapters' && (
          <View style={s.tabContainer}>
            {displayChapters.map((ch, idx) => {
              const isCurrent = idx === activeChapterIndex;
              return (
                <Pressable
                  key={ch.id || idx}
                  onPress={() => jumpToChapter(idx)}
                  style={{ width: '100%', marginBottom: 8 }}
                >
                  <GlassCard style={[s.chapterCard, isCurrent && s.chapterActive]}>
                    {isCurrent && <View style={s.chapterAccent} />}
                    <View style={s.chapterContent}>
                      <Text
                        variant="subhead"
                        rawColor={isCurrent ? C.textPrimary : C.textSecondary}
                        style={{ fontWeight: isCurrent ? '700' : '500' }}
                      >
                        {ch.title}
                      </Text>
                      <Text variant="monoTime" rawColor={isCurrent ? C.brandHero : C.textTertiary}>
                        {formatTime(ch.start_seconds * 1000)}
                      </Text>
                    </View>
                  </GlassCard>
                </Pressable>
              );
            })}
          </View>
        )}

        {/* Tab Content 2: Karaoke Transcript */}
        {activeTab === 'transcript' && (
          <ScrollView
            ref={transcriptScrollRef}
            style={s.transcriptScroll}
            nestedScrollEnabled
            showsVerticalScrollIndicator={false}
          >
            {transcriptSegments.map((seg, idx) => {
              const isCurrent = idx === activeSentenceIndex;
              return (
                <Pressable
                  key={idx}
                  onPress={() => seekToSentence(idx)}
                  style={[s.transcriptSentence, isCurrent && s.transcriptSentenceActive]}
                >
                  {isCurrent && <View style={s.transcriptGlowPill} />}
                  <Text
                    variant="body"
                    rawColor={isCurrent ? C.textPrimary : C.textTertiary}
                    style={{
                      lineHeight: 22,
                      fontWeight: isCurrent ? '700' : '400',
                      letterSpacing: 0.2,
                    }}
                  >
                    {seg.text}
                  </Text>
                  <Text variant="monoTime" rawColor={isCurrent ? C.brandHero : C.divider}>
                    {formatTime(seg.start_ms)}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        )}

        {/* Post-Playback Quality Feedback */}
        {activeTrack && (hasEnded || (durationMs > 0 && positionMs / durationMs >= 0.95)) && (
          <View style={{ width: '100%', marginTop: 20 }}>
            <AudioFeedbackCard trackId={activeTrack.id} userId={user?.id} />
          </View>
        )}
      </ScrollView>

      {/* Bookmark Toast */}
      {bookmarkToast && (
        <View style={s.toastPill}>
          <Sparkles size={14} color={C.brandHero} />
          <Text variant="caption" rawColor={C.textPrimary} style={{ fontWeight: '700' }}>
            {bookmarkToast}
          </Text>
        </View>
      )}

      {/* Sleep Timer Modal */}
      <Modal
        visible={showSleepModal}
        transparent
        animationType="fade"
        onRequestClose={() => setShowSleepModal(false)}
      >
        <Pressable style={s.modalBackdrop} onPress={() => setShowSleepModal(false)}>
          <GlassCard style={s.sleepModalCard}>
            <Text variant="headline" rawColor={C.textPrimary} style={{ marginBottom: 4 }}>
              Sleep Timer
            </Text>
            <Text variant="footnote" rawColor={C.textTertiary} style={{ marginBottom: 16 }}>
              {sleepTimerRemainingSec
                ? `Active: ${Math.ceil(sleepTimerRemainingSec / 60)} minutes remaining`
                : 'Pause playback automatically after selected duration'}
            </Text>

            <View style={{ gap: 8, width: '100%' }}>
              {SLEEP_OPTIONS.map((min) => (
                <Pressable
                  key={min}
                  style={[s.sleepOptionBtn, sleepTimerMinutes === min && s.sleepOptionActive]}
                  onPress={() => {
                    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                    setSleepTimer(min);
                    setShowSleepModal(false);
                  }}
                >
                  <Clock size={16} color={sleepTimerMinutes === min ? C.textInverse : C.textSecondary} />
                  <Text
                    variant="subhead"
                    rawColor={sleepTimerMinutes === min ? C.textInverse : C.textPrimary}
                    style={{ fontWeight: '600', flex: 1 }}
                  >
                    {min} Minutes
                  </Text>
                </Pressable>
              ))}

              {sleepTimerMinutes !== null && (
                <Pressable
                  style={[
                    s.sleepOptionBtn,
                    { backgroundColor: 'rgba(255, 82, 82, 0.15)', borderColor: 'rgba(255, 82, 82, 0.3)' },
                  ]}
                  onPress={() => {
                    setSleepTimer(null);
                    setShowSleepModal(false);
                  }}
                >
                  <Text
                    variant="subhead"
                    rawColor="#FF5252"
                    style={{ fontWeight: '700', textAlign: 'center', width: '100%' }}
                  >
                    Turn Off Timer
                  </Text>
                </Pressable>
              )}
            </View>
          </GlassCard>
        </Pressable>
      </Modal>
    </View>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#050D10' },
  handle: {
    width: 38,
    height: 4,
    borderRadius: 2,
    backgroundColor: 'rgba(255,255,255,0.25)',
    alignSelf: 'center',
    marginBottom: 8,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    marginBottom: 8,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  headerActionBtn: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  timerBadge: {
    position: 'absolute',
    top: 2,
    right: 2,
    backgroundColor: C.brandHero,
    borderRadius: 8,
    paddingHorizontal: 4,
    paddingVertical: 1,
  },
  timerBadgeText: {
    fontSize: 9,
    fontWeight: '800',
  },
  nowPlaying: { letterSpacing: 2, fontWeight: '700' },
  iconBtn: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  auxBtn: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  toastPill: {
    position: 'absolute',
    top: 70,
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: C.canvasSurfaceRaised,
    borderColor: C.brandHero,
    borderWidth: 1,
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 20,
    shadowColor: C.brandHero,
    shadowOpacity: 0.35,
    shadowRadius: 10,
    elevation: 8,
    zIndex: 999,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.75)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  sleepModalCard: {
    width: '100%',
    padding: 20,
    borderRadius: 20,
  },
  sleepOptionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderRadius: 12,
    backgroundColor: 'rgba(255,255,255,0.06)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.1)',
  },
  sleepOptionActive: {
    backgroundColor: C.brandHero,
    borderColor: C.brandHero,
  },
  scroll: { flex: 1 },
  content: { paddingHorizontal: 24, alignItems: 'center', gap: 16 },
  artworkCard: {
    width: 150,
    height: 150,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#12191E',
    borderColor: 'rgba(255, 255, 255, 0.08)',
    shadowColor: C.brandHero,
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.25,
    shadowRadius: 16,
    elevation: 8,
  },
  trackInfoRow: { flexDirection: 'row', alignItems: 'center', width: '100%', gap: 12 },
  trackInfoText: { flex: 1 },
  trackTitle: { marginBottom: 4 },
  trackAuthor: { fontSize: 13 },
  waveformWrap: {
    width: '100%',
    shadowColor: C.brandHero,
    shadowOpacity: 0.25,
    shadowRadius: 10,
    elevation: 4,
  },
  progressTouchArea: { width: '100%', paddingVertical: 10 },
  progressTrack: {
    width: '100%',
    height: 6,
    backgroundColor: C.canvasSurfaceHighlight,
    borderRadius: 3,
    overflow: 'hidden',
  },
  progressFill: { height: 6, borderRadius: 3, minWidth: 6 },
  timeRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    width: '100%',
    marginTop: -8,
  },
  speedRow: { flexDirection: 'row', gap: 10, justifyContent: 'center' },
  speedPill: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    backgroundColor: C.canvasSurfaceHighlight,
  },
  speedPillActive: { backgroundColor: C.brandHero },
  controls: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 36,
    marginVertical: 4,
  },
  controlBtn: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  playCircle: {
    width: 66,
    height: 66,
    borderRadius: 33,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: C.brandHero,
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.45,
    shadowRadius: 14,
    elevation: 8,
  },
  segmentedControl: {
    flexDirection: 'row',
    backgroundColor: '#12191E',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    borderRadius: 999,
    padding: 4,
    width: '100%',
    gap: 4,
  },
  segmentBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 8,
    borderRadius: 999,
    gap: 6,
  },
  segmentBtnActive: {
    backgroundColor: 'rgba(146,247,2,0.12)',
    borderWidth: 1,
    borderColor: C.brandHero,
  },
  tabContainer: { width: '100%' },
  chapterCard: {
    width: '100%',
    borderRadius: 14,
    padding: 14,
    flexDirection: 'row',
    overflow: 'hidden',
  },
  chapterActive: { borderColor: C.glassBorderActive },
  chapterAccent: {
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    width: 3,
    backgroundColor: C.brandHero,
    borderTopLeftRadius: 14,
    borderBottomLeftRadius: 14,
  },
  chapterContent: {
    flex: 1,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingLeft: 6,
  },
  transcriptScroll: { width: '100%', maxHeight: 220 },
  transcriptSentence: {
    paddingVertical: 10,
    paddingHorizontal: 12,
    borderRadius: 10,
    marginBottom: 6,
    position: 'relative',
    gap: 4,
  },
  transcriptSentenceActive: {
    backgroundColor: 'rgba(146,247,2,0.08)',
    borderLeftWidth: 3,
    borderLeftColor: C.brandHero,
  },
  transcriptGlowPill: {
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    width: 3,
    backgroundColor: C.brandHero,
  },
});

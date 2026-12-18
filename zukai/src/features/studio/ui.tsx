import { useEffect, useState } from 'react';
import { Alert, Modal, Pressable, ScrollView, StyleSheet, Text, View, Linking } from 'react-native';
import { router } from 'expo-router';
import { action, type Citation } from './api';

export const green = '#66BB6A',
  amber = '#F5B041',
  muted = '#9AA0A6',
  mono = 'JetBrainsMono_400Regular';
export const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#121212' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  card: {
    padding: 14,
    backgroundColor: '#1A1D1F',
    borderColor: '#2A2E33',
    borderWidth: 1,
    borderRadius: 20,
    gap: 10,
  },
  body: { fontFamily: 'Inter_400Regular', fontSize: 16, lineHeight: 24, color: '#F0F3F3' },
  title: { fontFamily: 'Inter_700Bold', fontSize: 20, color: 'white' },
  mono: { fontFamily: mono, color: muted, fontSize: 12, lineHeight: 19 },
  btn: {
    paddingHorizontal: 12,
    minWidth: 48,
    minHeight: 48,
    justifyContent: 'center',
    alignItems: 'center',
    borderRadius: 24,
    borderColor: '#2A2E33',
    borderWidth: 1,
    backgroundColor: '#1A1D1F',
  },
  btnText: { fontFamily: 'Inter_600SemiBold', color: '#91D795', fontSize: 13 },
  err: { color: '#ff8585', fontSize: 14 },
  quote: { backgroundColor: '#15181B', padding: 16, borderLeftColor: green, borderLeftWidth: 3 },
  list: { padding: 14, gap: 14 },
  header: { padding: 12, gap: 10, borderBottomWidth: 1, borderColor: '#2A2E33' },
});
export function Button({
  label,
  press,
  active,
  disabled,
  danger,
}: {
  label: string;
  press: () => void;
  active?: boolean;
  disabled?: boolean;
  danger?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={press}
      style={({ pressed }) => [
        s.btn,
        active && { backgroundColor: green },
        danger && { backgroundColor: '#EF5350' },
        { opacity: disabled ? 0.45 : pressed ? 0.7 : 1 },
      ]}
    >
      <Text style={[s.btnText, (active || danger) && { color: '#101611' }]}>{label}</Text>
    </Pressable>
  );
}
export function Rail({ children }: { children: React.ReactNode }) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={{ flexGrow: 0 }}
      contentContainerStyle={s.row}
    >
      {children}
    </ScrollView>
  );
}
export function back() {
  if (router.canGoBack()) router.back();
  else router.replace('/(tabs)/library');
}
export const clock = (seconds: number) =>
  Math.floor(seconds / 60)
    .toString()
    .padStart(2, '0') +
  ':' +
  Math.floor(seconds % 60)
    .toString()
    .padStart(2, '0');
export function Countdown({ until, job = false }: { until: number; job?: boolean }) {
  const [now, set] = useState(Date.now);
  useEffect(() => {
    const id = setInterval(() => set(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const left = Math.max(0, Math.ceil((until - now) / 1000));
  return (
    <Text style={[s.mono, { color: amber }]}>
      {left
        ? 'Cooling down · ' +
          (job ? 'Resuming' : 'Retry') +
          ' in ' +
          clock(left) +
          (job ? ' · 0 progress lost' : '')
        : job
          ? 'Checking capacity…'
          : 'Ready to retry'}
    </Text>
  );
}
export function Answer({
  text,
  items,
  show,
}: {
  text: string;
  items: Citation[];
  show: (c: Citation) => void;
}) {
  const tokens = text.split(
    /(https?:\/\/\S+|\x60[^\x60]*\x60|\*\*[^*]+\*\*|(?<![\w\[])\[\d+\](?![\w\[(\]]))/g,
  );
  return (
    <Text selectable style={s.body}>
      {tokens.map((part, i) => {
        const c = items.find((source) => '[' + source.n + ']' === part);
        if (c)
          return (
            <Text
              key={i}
              accessibilityRole="button"
              onPress={() => show(c)}
              style={[s.mono, { backgroundColor: '#203E2A', color: '#93DA9A' }]}
            >
              {' '}
              [ {c.page_number ? 'p.' + c.page_number : c.n} ]{' '}
            </Text>
          );
        if (part.startsWith('**'))
          return (
            <Text key={i} style={{ fontFamily: 'Inter_700Bold' }}>
              {part.slice(2, -2)}
            </Text>
          );
        if (part.charCodeAt(0) === 96)
          return (
            <Text key={i} style={{ fontFamily: mono }}>
              {part.slice(1, -1)}
            </Text>
          );
        return part;
      })}
    </Text>
  );
}
export function SourceSheet({
  citation,
  close,
  ask,
  id,
  format,
}: {
  citation?: Citation;
  close: () => void;
  ask: (q: string) => void;
  id: string;
  format: string;
}) {
  if (!citation) return null;
  const c = citation;
  return (
    <Modal transparent animationType="slide" visible onRequestClose={close}>
      <View style={{ flex: 1, justifyContent: 'flex-end', backgroundColor: '#000A' }}>
        <Pressable style={{ flex: 1 }} onPress={close} accessibilityLabel="Close excerpt" />
        <View style={[s.card, { paddingBottom: 38, maxHeight: '80%' }]}>
          <View style={s.row}>
            <Text style={[s.mono, { flex: 1 }]}>
              {[format, c.page_number ? 'p.' + c.page_number : '', c.section_title]
                .filter(Boolean)
                .join(' · ')}
            </Text>
            <Button label="Close" press={close} />
          </View>
          <ScrollView>
            <Text selectable style={[s.body, s.quote]}>
              {c.quote}
            </Text>
          </ScrollView>
          <Button
            active
            label="Ask about this excerpt"
            press={() => {
              close();
              ask('Explain this passage: ' + c.quote.slice(0, 1800));
            }}
          />
          {!!c.page_number && (
            <Button
              label={'Jump to page ' + c.page_number}
              press={async () => {
                try {
                  const { url } = await action(id, 'source');
                  await Linking.openURL(url + '#page=' + c.page_number);
                } catch {
                  Alert.alert('Unable to open the original document.');
                }
              }}
            />
          )}
        </View>
      </View>
    </Modal>
  );
}

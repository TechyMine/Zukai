import { fetch } from 'expo/fetch';
import { supabase } from '@/lib/supabase';

export type Language = 'english' | 'hinglish';
export type Citation = {
  n: number;
  chunk_id: string;
  quote: string;
  page_number: number | null;
  section_title?: string;
};
export type Message = {
  id: string;
  role: string;
  content: string;
  parent_message_id: string | null;
  modality: string;
  is_partial?: boolean;
  is_interrupted?: boolean;
  saved_as_note?: boolean;
  attached_audio_job_id?: string;
  attached_generation_job_id?: string;
  citations?: Citation[];
};
export type Conversation = {
  sessionId: string;
  history: Message[];
  leaf: string | null;
  pins: string[];
  language: Language;
  doc: { title: string; pages: number; format: string; starters: string[] };
};
export function branch(history: Message[], leaf: string | null) {
  const byId = new Map(history.map((m) => [m.id, m])),
    seen = new Set<string>(),
    rows: Message[] = [];
  while (leaf && !seen.has(leaf)) {
    seen.add(leaf);
    const m = byId.get(leaf);
    if (!m) break;
    rows.push(m);
    leaf = m.parent_message_id;
  }
  return rows.reverse();
}
export async function connection() {
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) throw new Error('Sign in again to continue.');
  const root = process.env.EXPO_PUBLIC_WORKER_URL?.replace(/\/+$/, '');
  if (!root) throw new Error('The worker address is missing. Configure EXPO_PUBLIC_WORKER_URL.');
  return {
    root: root + '/api/v1',
    headers: { Authorization: 'Bearer ' + session.access_token, 'Content-Type': 'application/json' },
  };
}
export async function request(path: string, data: object, signal?: AbortSignal) {
  const { root, headers } = await connection();
  const res = await fetch(root + path, { method: 'POST', headers, body: JSON.stringify(data), signal });
  if (!res.ok) {
    const msg = await res.json().catch(() => null);
    throw new Error(msg?.error || 'Could not reach Zukai. Please retry.');
  }
  return res;
}
export async function post<T>(path: string, data: object): Promise<T> {
  return (await request(path, data)).json();
}
export const historyFor = (documentId: string) => post<Conversation>('/chat/stream', { documentId });
export const action = (documentId: string, action: string, id?: string) =>
  post<{ url: string }>('/chat/action', { documentId, action, id });
export async function stream(
  data: object,
  signal: AbortSignal,
  receive: (type: string, payload: any) => void,
) {
  const res = await request('/chat/stream', data, signal);
  if (!res.body) throw new Error('Streaming unavailable.');
  const reader = res.body.getReader(),
    decoder = new TextDecoder();
  let pending = '',
    name = '',
    done = false;
  try {
    while (!done) {
      const part = await reader.read();
      if (part.done) break;
      const lines = (pending + decoder.decode(part.value, { stream: true })).split('\n');
      pending = lines.pop()!;
      for (const line of lines) {
        if (line.startsWith('event:')) name = line.slice(6).trim();
        if (!line.startsWith('data:')) continue;
        const payload = JSON.parse(line.slice(5));
        if (name === 'error') throw new Error(payload.message);
        receive(name, payload);
        done = name === 'done';
      }
    }
    if (!done) throw new Error('Response interrupted. Retry your question.');
  } finally {
    reader.releaseLock();
  }
}

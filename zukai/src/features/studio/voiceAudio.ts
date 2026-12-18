export type Eagerness = 'eager' | 'normal' | 'patient';
export function rms(pcm: Int16Array) {
  let sum = 0;
  for (let i = 0; i < pcm.length; i++) sum += pcm[i] * pcm[i];
  return Math.sqrt(sum / Math.max(1, pcm.length)) / 32768;
}
// Reframe hardware-rate interleaved PCM as 320-sample mono packets.
export class Framer {
  private phase = 0;
  private offset = 0;
  private samples = new Int16Array(320);
  push(data: ArrayBuffer, rate: number, channels: number, emit: (frame: Int16Array) => void) {
    const input = new Int16Array(data);
    for (let i = 0; i < input.length; i += channels) {
      this.phase += 16000;
      while (this.phase >= rate) {
        this.phase -= rate;
        this.samples[this.offset++] = input[i];
        if (this.offset === 320) {
          emit(this.samples);
          this.samples = new Int16Array(320);
          this.offset = 0;
        }
      }
    }
  }
}
export class Vad {
  private floor = -60;
  private hits = 0;
  private silence = 0;
  private count = 0;
  private pre: Int16Array[] = [];
  active = false;
  reset() {
    this.hits = this.silence = this.count = 0;
    this.active = false;
    this.pre = [];
  }
  frame(
    pcm: Int16Array,
    playing: boolean,
    manual: boolean,
    held: boolean,
    mode: Eagerness,
    send: (data: Int16Array) => void,
    begin: () => void,
    end: () => void,
  ) {
    const db = 20 * Math.log10(Math.max(0.00001, rms(pcm)));
    const voiced = manual ? held : db > Math.max(playing ? -24 : -44, this.floor + (playing ? 20 : 11));
    if (!this.active) {
      if (!playing && !voiced) this.floor = Math.min(-34, this.floor * 0.96 + db * 0.04);
      if (!manual || held) {
        this.pre.push(pcm);
        if (this.pre.length > 8) this.pre.shift();
      }
      this.hits = voiced ? this.hits + 1 : 0;
      if (this.hits < (manual ? 1 : playing ? 3 : 2)) return;
      this.active = true;
      begin();
      this.pre.forEach(send);
      this.count = this.pre.length;
      this.pre = [];
      return;
    }
    this.silence = voiced ? 0 : this.silence + 20;
    if (
      (manual && !held) ||
      this.silence >= { normal: 900, eager: 550, patient: 1500 }[mode] ||
      this.count >= 2950
    ) {
      this.reset();
      end();
      return;
    }
    this.count++;
    send(pcm);
  }
}
export function unpack(frame: ArrayBuffer, sequence: number) {
  if (frame.byteLength < 6 || frame.byteLength % 2 || new DataView(frame).getUint32(0) !== sequence)
    return null;
  return new Int16Array(frame, 4);
}
export function wav(pcm: Int16Array) {
  const out = new Uint8Array(44 + pcm.byteLength),
    v = new DataView(out.buffer);
  const tag = (i: number, t: string) => {
    for (let j = 0; j < t.length; j++) out[i + j] = t.charCodeAt(j);
  };
  tag(0, 'RIFF');
  v.setUint32(4, 36 + pcm.byteLength, true);
  tag(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, 24000, true);
  v.setUint32(28, 48000, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  tag(36, 'data');
  v.setUint32(40, pcm.byteLength, true);
  out.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), 44);
  return out;
}

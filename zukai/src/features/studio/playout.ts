import { createAudioPlayer } from 'expo-audio';
import { File, Paths } from 'expo-file-system';
import { randomUUID } from 'expo-crypto';
import { rms, wav } from './voiceAudio';
export class Playout {
  private queue: Int16Array[] = [];
  private output?: ReturnType<typeof createAudioPlayer>;
  private file?: File;
  private elapsed = 0;
  constructor(
    private level: (value: number) => void,
    private failed: () => void,
  ) {}
  get active() {
    return !!this.output;
  }
  get offset() {
    return this.elapsed + Math.round((this.output?.currentTime ?? 0) * 1000);
  }
  enqueue(pcm: Int16Array) {
    this.queue.push(pcm);
    if (!this.output) this.play();
  }
  private play() {
    const pcm = this.queue.shift();
    if (!pcm) return;
    try {
      const file = (this.file = new File(Paths.cache, 'speech-' + randomUUID() + '.wav'));
      file.write(wav(pcm));
      const player = (this.output = createAudioPlayer(file.uri, { updateInterval: 60 }));
      player.addListener('playbackStatusUpdate', (status) => {
        if (this.output !== player) return;
        const index = Math.floor(status.currentTime * 24000);
        this.level(Math.min(1, rms(pcm.subarray(index, index + 1440)) * 6));
        if (status.didJustFinish || status.playbackState === 'error') {
          this.elapsed += Math.round(pcm.length / 24);
          this.release();
          if (status.playbackState === 'error') this.failed();
          this.play();
        }
      });
      player.play();
    } catch {
      this.release();
      this.failed();
    }
  }
  private release() {
    const p = this.output;
    this.output = undefined;
    try {
      p?.pause();
      p?.remove();
    } catch {}
    try {
      if (this.file?.exists) this.file.delete();
    } catch {}
    this.file = undefined;
    this.level(0);
  }
  flush() {
    this.queue = [];
    this.elapsed = 0;
    this.release();
  }
}

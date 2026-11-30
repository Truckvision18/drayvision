/**
 * Voice guidance (pilot: platform TTS). A small, testable queue in front of the speech engine:
 *  - one utterance at a time — guidance never talks over itself;
 *  - each prompt is spoken at most once (keyed, e.g. maneuver 3 @ 300 m);
 *  - reroute / arrival prompts jump the queue and drop pending maneuver prompts (now wrong);
 *  - prompts that waited too long are dropped, never spoken late ("turn left" 200 m too late is worse than silence);
 *  - mute stops speech immediately.
 * Limits come from config.voice.
 */
export interface Speaker {
  /** Resolves when the utterance has finished (or was stopped / failed). */
  speak(text: string): Promise<void>;
  stop(): Promise<void>;
}

export type VoicePriority = 'maneuver' | 'reroute' | 'arrival';

export interface Utterance {
  /** Dedupe key: the same key is never spoken twice. */
  key: string;
  text: string;
  priority: VoicePriority;
  createdAt: number;
}

export interface VoiceConfig {
  /** Drop prompts older than this before they are spoken. */
  staleAfterMs: number;
  /** Most prompts waiting at once (oldest maneuver prompts are dropped first). */
  maxPending: number;
}

const RANK: Record<VoicePriority, number> = { arrival: 0, reroute: 1, maneuver: 2 };

export class VoiceQueue {
  private queue: Utterance[] = [];
  private seen = new Set<string>();
  private speaking = false;
  private muted = false;
  /** Everything actually handed to the speaker, in order (for tests / debugging). */
  readonly spoken: string[] = [];

  constructor(
    private readonly speaker: Speaker,
    private readonly cfg: VoiceConfig,
    private readonly now: () => number = Date.now,
  ) {}

  get pending(): readonly Utterance[] {
    return this.queue;
  }

  get isMuted(): boolean {
    return this.muted;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) {
      this.queue = [];
      void this.speaker.stop().catch(() => undefined);
    }
  }

  say(text: string, key: string, priority: VoicePriority = 'maneuver'): void {
    if (this.muted || this.seen.has(key) || text.trim() === '') return;
    this.seen.add(key);
    if (priority !== 'maneuver') {
      // A reroute or arrival makes any queued turn prompt wrong.
      this.queue = this.queue.filter((u) => u.priority !== 'maneuver');
    }
    this.queue.push({ key, text, priority, createdAt: this.now() });
    this.queue.sort((a, b) => RANK[a.priority] - RANK[b.priority] || a.createdAt - b.createdAt);
    while (this.queue.length > this.cfg.maxPending) {
      const idx = this.queue.map((u) => u.priority).lastIndexOf('maneuver');
      this.queue.splice(idx >= 0 ? idx : this.queue.length - 1, 1);
    }
    void this.drain();
  }

  /** Forget everything (new trip): prompts from the last route must not be suppressed or replayed. */
  reset(): void {
    this.queue = [];
    this.seen.clear();
    void this.speaker.stop().catch(() => undefined);
  }

  private async drain(): Promise<void> {
    if (this.speaking) return;
    this.speaking = true;
    try {
      for (;;) {
        const next = this.queue.shift();
        if (!next) break;
        if (this.muted) continue;
        if (this.now() - next.createdAt > this.cfg.staleAfterMs) continue; // too late to be useful
        this.spoken.push(next.text);
        await this.speaker.speak(next.text).catch(() => undefined);
      }
    } finally {
      this.speaking = false;
    }
  }
}

/** A speaker that says nothing (voice unavailable / tests that don't care). */
export const silentSpeaker: Speaker = { speak: async () => undefined, stop: async () => undefined };

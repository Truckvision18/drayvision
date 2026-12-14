import Speech from '@mhpdev/react-native-speech';
import { config } from '../config';
import type { Speaker } from './voice';

/**
 * Platform text-to-speech (iOS AVSpeechSynthesizer / Android TextToSpeech) via
 * @mhpdev/react-native-speech (a TurboModule). `speak` resolves when the utterance finishes,
 * is stopped, or fails — so the voice queue can wait its turn instead of talking over itself.
 */
export function createPlatformSpeaker(): Speaker {
  try {
    Speech.configure({ language: config.voice.language, rate: config.voice.rate });
  } catch {
    // voice engine unavailable — speak() below resolves immediately
  }
  return {
    speak: (text) =>
      new Promise<void>((resolve) => {
        let id: string | null = null;
        const subs: Array<{ remove(): void }> = [];
        // Safety net: if the engine never reports back, don't let guidance go silent forever.
        const timer = setTimeout(() => done(), config.voice.maxUtteranceMs + text.length * config.voice.msPerChar);
        const done = (e?: { id?: string }) => {
          if (e?.id !== undefined && id !== null && e.id !== id) return;
          clearTimeout(timer);
          subs.forEach((s) => s.remove());
          resolve();
        };
        try {
          subs.push(Speech.onFinish(done), Speech.onStopped(done), Speech.onError(done));
          Speech.speak(text).then(
            (spokenId) => {
              id = spokenId ?? null;
            },
            () => done(),
          );
        } catch {
          done();
        }
      }),
    stop: async () => {
      try {
        await Speech.stop();
      } catch {
        // nothing to stop
      }
    },
  };
}

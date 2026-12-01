/**
 * Completion chime — a short, warm two-note ascending perfect-fifth
 * (A5 → E6) played when the agent hands a turn back to the user.
 *
 * Synthesised with the Web Audio API instead of shipping an audio asset:
 * zero binary payload, no decode latency, fully tunable. Kept deliberately
 * soft — low gain, sine tone with a faint triangle overtone for a glassy
 * body, gentle exponential decay. A power user hears this dozens of times a
 * day, so it must read as a calm "your turn" cue, never a jarring alert.
 *
 * Why an ascending perfect fifth: an upward, consonant interval is the most
 * universally "resolved / done" musical gesture — it lands as completion
 * rather than warning (a descending or dissonant pair reads as an error).
 */

type AudioContextCtor = typeof AudioContext;

// One context for the tab; browsers cap the number you can create and
// re-creating per chime leaks. Lazily built on first play (post user
// gesture) so we never trip autoplay policy on page load.
let sharedContext: AudioContext | null = null;

function resolveAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

function getAudioContext(): AudioContext | null {
  const Ctor = resolveAudioContextCtor();
  if (!Ctor) return null;
  if (!sharedContext) {
    try {
      sharedContext = new Ctor();
    } catch {
      return null;
    }
  }
  return sharedContext;
}

interface ChimeNote {
  /** Pitch in Hz. */
  freq: number;
  /** Start offset from "now", seconds. The second note overlaps the first's
   *  decay so the pair rings like an arpeggio, not two staccato beeps. */
  at: number;
  /** Note length, seconds. */
  duration: number;
}

// A5 (880) → E6 (1318.51): a perfect fifth ascending, soprano register so it
// cuts through ambient noise without being shrill.
const CHIME_NOTES: readonly ChimeNote[] = [
  { freq: 880.0, at: 0, duration: 0.38 },
  { freq: 1318.51, at: 0.11, duration: 0.44 },
];

const PEAK_GAIN = 0.16; // soft — full-scale (1.0) would be painful on repeat
const ATTACK_SECONDS = 0.008; // fast ramp from silence avoids a click transient
const OVERTONE_MIX = 0.25; // faint triangle for warmth, kept under the sine

/**
 * Play the completion chime. Safe to call anywhere: no-ops when the Web
 * Audio API is unavailable (SSR, headless tests) and swallows resume
 * rejections (e.g. no prior user gesture) rather than surfacing an error.
 */
export function playCompletionChime(): void {
  const ctx = getAudioContext();
  if (!ctx) return;

  // Autoplay policy suspends the context until a user gesture. The user
  // started the turn with a click/keypress, so resume() resolves; ignore
  // rejection in environments where it doesn't.
  if (ctx.state === "suspended") void ctx.resume().catch(() => {});

  const now = ctx.currentTime;
  for (const note of CHIME_NOTES) {
    const start = now + note.at;
    const end = start + note.duration;

    // Shared per-note envelope: silence → peak → near-silence (exponential
    // decay can't reach 0, so we target a tiny epsilon).
    const envelope = ctx.createGain();
    envelope.gain.setValueAtTime(0, start);
    envelope.gain.linearRampToValueAtTime(PEAK_GAIN, start + ATTACK_SECONDS);
    envelope.gain.exponentialRampToValueAtTime(0.0001, end);
    envelope.connect(ctx.destination);

    const sine = ctx.createOscillator();
    sine.type = "sine";
    sine.frequency.setValueAtTime(note.freq, start);
    sine.connect(envelope);

    const overtoneGain = ctx.createGain();
    overtoneGain.gain.setValueAtTime(OVERTONE_MIX, start);
    overtoneGain.connect(envelope);
    const triangle = ctx.createOscillator();
    triangle.type = "triangle";
    triangle.frequency.setValueAtTime(note.freq, start);
    triangle.connect(overtoneGain);

    sine.start(start);
    sine.stop(end + 0.02);
    triangle.start(start);
    triangle.stop(end + 0.02);
  }
}

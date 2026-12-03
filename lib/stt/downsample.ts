/**
 * Microphone sound brought down to 16 kHz before it is streamed.
 *
 * A phone's microphone runs at 44.1 or 48 kHz, and live dictation used to send every sample:
 * about 5.8 MB a minute, on wards where one bar of signal is normal. Speech recognition works
 * at 16 kHz — everything above 8 kHz is thrown away at the other end — so sending 16 kHz
 * carries the same speech in a third of the data.
 *
 * Done here rather than by asking the browser for a 16 kHz AudioContext, because iOS web views
 * have not all honoured that, and this is the same arithmetic on every phone.
 *
 * The sound is low-pass filtered first (a windowed-sinc filter cutting off just under 8 kHz):
 * dropping samples without it folds the hiss above 8 kHz back down over the consonants, which
 * is exactly where "fifteen" and "fifty" differ.
 */
export const SPEECH_RATE = 16_000;

export class Downsampler {
  /** The rate of what process() returns: 16 kHz, or the microphone's own rate if that is lower. */
  readonly outputRate: number;
  private readonly ratio: number;
  private readonly taps: Float32Array;
  private readonly half: number;
  /** Samples carried over from the last call: the filter needs neighbours on both sides. */
  private held = new Float32Array(0);
  /** Where the next output sample sits, as a (fractional) index into held + the next input. */
  private at: number;

  constructor(inputRate: number, targetRate = SPEECH_RATE) {
    this.outputRate = Math.min(inputRate, targetRate);
    this.ratio = inputRate / this.outputRate;
    // Wider for a bigger step, so the cut-off stays as sharp relative to the new rate.
    this.half = Math.ceil(8 * this.ratio);
    this.taps = lowPass(this.half, (0.45 * this.outputRate) / inputRate);
    this.at = this.half;
  }

  /** The next stretch of microphone sound in; the same stretch at the output rate out. */
  process(input: Float32Array): Float32Array {
    if (this.ratio === 1) return input;

    const sound = new Float32Array(this.held.length + input.length);
    sound.set(this.held);
    sound.set(input, this.held.length);

    const out = new Float32Array(Math.max(0, Math.ceil((sound.length - this.half - 1 - this.at) / this.ratio)));
    let n = 0;
    // An output sample needs the filter's full width either side of it, and one more to the
    // right when it falls between two input samples (44.1 kHz does not divide by 16).
    for (; this.at + this.half + 1 < sound.length; this.at += this.ratio) {
      const i = Math.floor(this.at);
      const between = this.at - i;
      const a = this.filtered(sound, i);
      out[n++] = between === 0 ? a : a + (this.filtered(sound, i + 1) - a) * between;
    }

    const keepFrom = Math.max(0, Math.floor(this.at) - this.half);
    this.held = sound.slice(keepFrom);
    this.at -= keepFrom;
    return n === out.length ? out : out.subarray(0, n);
  }

  private filtered(sound: Float32Array, centre: number): number {
    let sum = 0;
    for (let k = 0; k < this.taps.length; k++) sum += sound[centre - this.half + k] * this.taps[k];
    return sum;
  }
}

/** A Hamming-windowed sinc low-pass, 2·half+1 taps, `cutoff` as a fraction of the input rate. */
function lowPass(half: number, cutoff: number): Float32Array {
  const taps = new Float32Array(2 * half + 1);
  let total = 0;
  for (let k = 0; k < taps.length; k++) {
    const x = k - half;
    const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
    taps[k] = sinc * (0.54 + 0.46 * Math.cos((Math.PI * x) / half));
    total += taps[k];
  }
  // Unity gain at 0 Hz: a steady level comes out at the level it went in.
  for (let k = 0; k < taps.length; k++) taps[k] /= total;
  return taps;
}

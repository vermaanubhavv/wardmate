import { describe, expect, it } from "vitest";
import { Downsampler } from "../downsample";

/** Live dictation's sound at 16 kHz: same speech, a third of the data, nothing folded over. */

const tone = (hz: number, rate: number, seconds = 0.5) =>
  Float32Array.from({ length: Math.round(rate * seconds) }, (_, i) => Math.sin((2 * Math.PI * hz * i) / rate));

/** Loudness of the middle of a signal, away from the filter settling at each end. */
const level = (s: Float32Array) => {
  const mid = s.subarray(Math.floor(s.length * 0.2), Math.floor(s.length * 0.8));
  return Math.sqrt(mid.reduce((a, v) => a + v * v, 0) / mid.length) * Math.SQRT2;
};

/** The dominant pitch, from how often the wave crosses zero. */
const pitch = (s: Float32Array, rate: number) => {
  let crossings = 0;
  for (let i = 1; i < s.length; i++) if (s[i - 1] < 0 !== s[i] < 0) crossings++;
  return (crossings / 2 / s.length) * rate;
};

const inChunks = (d: Downsampler, input: Float32Array, size: number) => {
  const parts: number[] = [];
  for (let i = 0; i < input.length; i += size) parts.push(...d.process(input.subarray(i, i + size)));
  return Float32Array.from(parts);
};

describe("Downsampler", () => {
  it("sends a third of the samples from a 48 kHz microphone", () => {
    const d = new Downsampler(48_000);
    const out = inChunks(d, tone(1000, 48_000, 1), 4096);
    expect(d.outputRate).toBe(16_000);
    expect(out.length).toBeGreaterThan(15_900);
    expect(out.length).toBeLessThanOrEqual(16_000);
  });

  it.each([300, 1000, 3000, 6000])("keeps speech at %i Hz at its own pitch and loudness", (hz) => {
    const out = inChunks(new Downsampler(48_000), tone(hz, 48_000), 4096);
    expect(pitch(out, 16_000)).toBeCloseTo(hz, -1.5);
    expect(level(out)).toBeGreaterThan(0.95);
    expect(level(out)).toBeLessThan(1.05);
  });

  it.each([9000, 12_000, 20_000])("removes %i Hz, which would otherwise fold down over speech", (hz) => {
    expect(level(inChunks(new Downsampler(48_000), tone(hz, 48_000), 4096))).toBeLessThan(0.02);
  });

  it("gives the same sound however the microphone cuts it into buffers", () => {
    const input = tone(1700, 48_000);
    const whole = new Downsampler(48_000).process(input);
    for (const size of [128, 1000, 4096]) {
      const pieces = inChunks(new Downsampler(48_000), input, size);
      expect(pieces.length).toBe(whole.length);
      expect(Math.max(...pieces.map((v, i) => Math.abs(v - whole[i])))).toBeLessThan(1e-6);
    }
  });

  it("handles 44.1 kHz, which does not divide by 16", () => {
    const d = new Downsampler(44_100);
    const out = inChunks(d, tone(1000, 44_100, 1), 4096);
    expect(Math.abs(out.length - 16_000)).toBeLessThan(40);
    expect(pitch(out, 16_000)).toBeCloseTo(1000, -1.5);
    expect(level(out)).toBeGreaterThan(0.95);
    expect(level(inChunks(new Downsampler(44_100), tone(12_000, 44_100), 4096))).toBeLessThan(0.02);
  });

  it("leaves a microphone already at or below 16 kHz alone", () => {
    const d = new Downsampler(16_000);
    const input = tone(1000, 16_000, 0.1);
    expect(d.process(input)).toBe(input);
    expect(new Downsampler(8000).outputRate).toBe(8000);
  });
});

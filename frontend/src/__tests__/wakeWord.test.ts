import { describe, it, expect } from 'vitest';
import { ClapTransientDetector, parseWakeWord } from '../utils/wakeWord';

describe('parseWakeWord', () => {
  it('detects standalone "Hey", "Tony", and "Hey Tony" wake triggers', () => {
    expect(parseWakeWord('Hey.')).toEqual({
      matched: true,
      wakePhrase: 'Hey',
      inlineCommand: '',
    });
    expect(parseWakeWord('Tony')).toEqual({
      matched: true,
      wakePhrase: 'Tony',
      inlineCommand: '',
    });
    expect(parseWakeWord('Hey, Tony!')).toEqual({
      matched: true,
      wakePhrase: 'Hey Tony',
      inlineCommand: '',
    });
    expect(parseWakeWord('toni')).toEqual({
      matched: true,
      wakePhrase: 'Tony',
      inlineCommand: '',
    });
  });

  it('extracts inline commands following the wake trigger', () => {
    expect(parseWakeWord('Hey Tony, open YouTube in Brave.')).toEqual({
      matched: true,
      wakePhrase: 'Hey Tony',
      inlineCommand: 'open YouTube in Brave.',
    });
    expect(parseWakeWord('Tony where am I stuck?')).toEqual({
      matched: true,
      wakePhrase: 'Tony',
      inlineCommand: 'where am I stuck?',
    });
    expect(parseWakeWord('Hey open terminal')).toEqual({
      matched: true,
      wakePhrase: 'Hey',
      inlineCommand: 'open terminal',
    });
  });

  it('does not falsely trigger on normal sentences', () => {
    expect(parseWakeWord('What is the weather today?').matched).toBe(false);
    expect(parseWakeWord('Explain binary search trees').matched).toBe(false);
    expect(parseWakeWord('').matched).toBe(false);
  });

  it('detects a single percussive clap once while ignoring steady ambient noise or sustained speech', () => {
    const detector = new ClapTransientDetector();

    // Quiet baseline frames should not trigger
    expect(detector.sample({ rms: 0.02, peak: 0.06, highFreqEnergy: 0.03, nowMs: 100 })).toBe(false);
    expect(detector.sample({ rms: 0.02, peak: 0.06, highFreqEnergy: 0.03, nowMs: 140 })).toBe(false);

    // 1-time sharp clap impulse followed by fast decay -> triggers cleanly once
    expect(detector.sample({ rms: 0.28, peak: 0.72, highFreqEnergy: 0.24, nowMs: 200 })).toBe(false);
    expect(detector.sample({ rms: 0.04, peak: 0.11, highFreqEnergy: 0.04, nowMs: 260 })).toBe(true);

    // Cooldown prevents immediate bounce
    expect(detector.sample({ rms: 0.3, peak: 0.75, highFreqEnergy: 0.22, nowMs: 400 })).toBe(false);
    expect(detector.sample({ rms: 0.03, peak: 0.09, highFreqEnergy: 0.04, nowMs: 460 })).toBe(false);

    // After cooldown, sustained speech (> 260ms high RMS) must NOT trigger as a clap
    expect(detector.sample({ rms: 0.22, peak: 0.55, highFreqEnergy: 0.18, nowMs: 2500 })).toBe(false);
    expect(detector.sample({ rms: 0.2, peak: 0.5, highFreqEnergy: 0.16, nowMs: 2650 })).toBe(false);
    expect(detector.sample({ rms: 0.19, peak: 0.48, highFreqEnergy: 0.15, nowMs: 2800 })).toBe(false);

    // Whisper annotation tag fallback also matches
    expect(parseWakeWord('[clap]')).toEqual({
      matched: true,
      wakePhrase: 'Clap',
      inlineCommand: '',
    });
  });
});

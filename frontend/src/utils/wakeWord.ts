export interface WakeWordMatch {
  matched: boolean;
  wakePhrase: string | null;
  inlineCommand: string;
}

const TONY_WAKE_REGEX =
  /^(?:(?:hey|hi|ok|okay|yo|hello)[,\s]+)?(tony|toni|toney|tonie)(?:[,\s.:;!?-]+(.*))?$/i;

const HEY_STANDALONE_REGEX = /^(hey|hey there)[,\s.:;!?]*$/i;

const HEY_WITH_COMMAND_REGEX = /^(hey|hey assistant|hey jarvis)[,\s.:;!?]+(.+)$/i;

const CLAP_TEXT_REGEX = /^(?:\[?(?:clap|applause|clapping)\]?|\*claps?\*)$/i;

/**
 * Real-time acoustic single-clap transient detector.
 * Identifies sharp, broadband percussive spikes that decay quickly,
 * distinguishing 1 clap cleanly from steady ambient noise or sustained speech.
 */
export class ClapTransientDetector {
  private noiseFloor = 0.025;
  private candidateStartedAt = 0;
  private peakRms = 0;
  private cooldownUntil = 0;

  public sample(params: {
    rms: number;
    peak: number;
    highFreqEnergy: number;
    nowMs: number;
  }): boolean {
    const { rms, peak, highFreqEnergy, nowMs } = params;
    if (nowMs < this.cooldownUntil) {
      this.candidateStartedAt = 0;
      this.peakRms = 0;
      return false;
    }

    // Track quiet ambient floor slowly
    if (this.candidateStartedAt === 0 && rms < 0.09) {
      this.noiseFloor = this.noiseFloor * 0.9 + rms * 0.1;
    }

    const triggerRmsThreshold = Math.max(0.13, this.noiseFloor * 4.2);

    if (this.candidateStartedAt === 0) {
      if (rms >= triggerRmsThreshold && peak >= 0.4 && highFreqEnergy >= 0.1) {
        this.candidateStartedAt = nowMs;
        this.peakRms = rms;
      }
      return false;
    }

    const elapsed = nowMs - this.candidateStartedAt;
    if (rms > this.peakRms) {
      this.peakRms = rms;
    }

    // Sustained energy (> 260ms) is speech/music rather than a single clap
    if (elapsed > 260) {
      this.candidateStartedAt = 0;
      this.peakRms = 0;
      return false;
    }

    // Sharp decay after short percussive peak => confirmed 1-time clap
    if (elapsed >= 30 && rms <= Math.max(0.065, this.peakRms * 0.44)) {
      this.candidateStartedAt = 0;
      this.peakRms = 0;
      this.cooldownUntil = nowMs + 1800;
      return true;
    }

    return false;
  }

  public reset(): void {
    this.candidateStartedAt = 0;
    this.peakRms = 0;
    this.cooldownUntil = 0;
  }
}

/**
 * Match spoken transcripts starting with "Hey", "Tony", or "Hey Tony" (or Whisper clap tag).
 * Returns optional trailing inline command so "Hey Tony, open YouTube in Brave" runs in one shot.
 */
export function parseWakeWord(rawTranscript: string): WakeWordMatch {
  const cleaned = (rawTranscript || '')
    .trim()
    .replace(/^[\s.,!?;:"'-]+/, '')
    .replace(/\s+/g, ' ');

  if (!cleaned) {
    return { matched: false, wakePhrase: null, inlineCommand: '' };
  }

  if (CLAP_TEXT_REGEX.test(cleaned)) {
    return {
      matched: true,
      wakePhrase: 'Clap',
      inlineCommand: '',
    };
  }

  const tonyMatch = cleaned.match(TONY_WAKE_REGEX);
  if (tonyMatch) {
    const trailing = (tonyMatch[2] || '').trim().replace(/^[,\s.:;!?-]+/, '');
    const hadHey = /^(hey|hi|ok|okay|yo|hello)\b/i.test(cleaned);
    return {
      matched: true,
      wakePhrase: hadHey ? 'Hey Tony' : 'Tony',
      inlineCommand: trailing,
    };
  }

  if (HEY_STANDALONE_REGEX.test(cleaned)) {
    return {
      matched: true,
      wakePhrase: 'Hey',
      inlineCommand: '',
    };
  }

  const heyCmdMatch = cleaned.match(HEY_WITH_COMMAND_REGEX);
  if (heyCmdMatch) {
    const trailing = (heyCmdMatch[2] || '').trim();
    const wordCount = trailing.split(/\s+/).filter(Boolean).length;
    if (wordCount >= 1) {
      return {
        matched: true,
        wakePhrase: heyCmdMatch[1].trim(),
        inlineCommand: trailing,
      };
    }
  }

  return { matched: false, wakePhrase: null, inlineCommand: '' };
}

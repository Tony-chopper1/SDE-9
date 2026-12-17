import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Layer 3: visual perception and fallback interaction.
 *
 * Accessibility (AT-SPI) and native APIs are always preferred. This layer is
 * only consulted when those layers cannot expose a control or text, and it
 * degrades gracefully when screen capture or OCR are unavailable on the host.
 *
 * OCR is optional: when `tesseract` is not installed the layer reports the
 * limitation instead of pretending a visual match succeeded.
 */

export interface VisualFrameLike {
  imageBase64: string;
  width: number;
  height: number;
  capturedAt: number;
}

export interface VisualTextMatch {
  text: string;
  confidence: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface VisualLayerStatus {
  captureSupported: boolean;
  captureAvailable: boolean;
  ocrAvailable: boolean;
  lastFrameAt: number | null;
  limitation: string | null;
}

export type VisualCommandRunner = (
  command: string,
  args: string[],
  options?: { cwd?: string; timeoutMs?: number }
) => Promise<{ ok: boolean; stdout: string; stderr: string; error?: string }>;

function defaultRunner(
  command: string,
  args: string[],
  options: { cwd?: string; timeoutMs?: number } = {}
): Promise<{ ok: boolean; stdout: string; stderr: string; error?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: {
      ok: boolean;
      stdout: string;
      stderr: string;
      error?: string;
    }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    try {
      const child = spawn(command, args, {
        cwd: options.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
        if (stdout.length > 500_000) stdout = stdout.slice(0, 500_000);
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
        if (stderr.length > 20_000) stderr = stderr.slice(0, 20_000);
      });
      child.on('error', (error) =>
        finish({ ok: false, stdout, stderr, error: error.message })
      );
      child.on('close', (code) => finish({ ok: code === 0, stdout, stderr }));
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish({ ok: false, stdout, stderr, error: 'ocr_timed_out' });
      }, options.timeoutMs ?? 15_000);
      child.on('close', () => clearTimeout(timer));
    } catch (error) {
      finish({
        ok: false,
        stdout: '',
        stderr: '',
        error: error instanceof Error ? error.message : 'spawn_failed',
      });
    }
  });
}

function parseTsv(output: string): VisualTextMatch[] {
  const matches: VisualTextMatch[] = [];
  const lines = output.split(/\r?\n/);
  for (let index = 1; index < lines.length; index += 1) {
    const columns = lines[index].split('\t');
    if (columns.length < 12) continue;
    const level = Number(columns[0]);
    if (level !== 5) continue;
    const text = (columns[11] || '').trim();
    if (!text) continue;
    const confidence = Number(columns[10]);
    if (!Number.isFinite(confidence) || confidence < 30) continue;
    matches.push({
      text,
      confidence,
      x: Number(columns[6]) || 0,
      y: Number(columns[7]) || 0,
      width: Number(columns[8]) || 0,
      height: Number(columns[9]) || 0,
    });
  }
  return matches;
}

export class VisualInteractionLayer {
  private ocrChecked = false;
  private ocrReady = false;
  private lastFrame: VisualFrameLike | null = null;
  private readonly runCommand: VisualCommandRunner;

  constructor(
    private readonly deps: {
      captureSupported: () => boolean;
      captureFrame?: () => Promise<VisualFrameLike | null>;
      runCommand?: VisualCommandRunner;
    }
  ) {
    this.runCommand = deps.runCommand ?? defaultRunner;
  }

  /** Keep the most recent streamed frame so OCR can run without restarting capture. */
  public updateFrame(frame: VisualFrameLike | null): void {
    this.lastFrame = frame;
  }

  public getLatestFrame(): VisualFrameLike | null {
    return this.lastFrame;
  }

  public async ensureOcrAvailability(): Promise<boolean> {
    if (this.ocrChecked) return this.ocrReady;
    this.ocrChecked = true;
    const probe = await this.runCommand('tesseract', ['--version'], { timeoutMs: 4000 });
    this.ocrReady = probe.ok;
    return this.ocrReady;
  }

  public isOcrAvailable(): boolean {
    return this.ocrReady;
  }

  public async getFrame(): Promise<VisualFrameLike | null> {
    if (this.deps.captureFrame) {
      const captured = await this.deps.captureFrame();
      if (captured) {
        this.lastFrame = captured;
        return captured;
      }
    }
    return this.lastFrame;
  }

  public async readScreenText(): Promise<{
    ok: boolean;
    text: string;
    matches: VisualTextMatch[];
    message: string;
    error?: string;
  }> {
    const frame = await this.getFrame();
    if (!frame) {
      return {
        ok: false,
        text: '',
        matches: [],
        message:
          'Visual capture is unavailable. Grant screen-capture permission or rely on accessibility content.',
        error: 'capture_unavailable',
      };
    }
    const ocrAvailable = await this.ensureOcrAvailability();
    if (!ocrAvailable) {
      return {
        ok: false,
        text: '',
        matches: [],
        message:
          'Visual OCR is not available because tesseract is not installed. Accessibility content is the only text source.',
        error: 'ocr_unavailable',
      };
    }

    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sde-visual-'));
    const imagePath = path.join(tempDir, 'frame.jpg');
    try {
      await fs.promises.writeFile(imagePath, Buffer.from(frame.imageBase64, 'base64'));
      const result = await this.runCommand(
        'tesseract',
        [imagePath, 'stdout', '--psm', '11', 'tsv'],
        { timeoutMs: 20_000 }
      );
      if (!result.ok) {
        return {
          ok: false,
          text: '',
          matches: [],
          message: `OCR failed: ${result.error || result.stderr || 'unknown error'}.`,
          error: 'ocr_failed',
        };
      }
      const matches = parseTsv(result.stdout);
      const text = matches
        .map((match) => match.text)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      return {
        ok: true,
        text,
        matches,
        message: text
          ? `OCR read ${text.length} characters from the captured frame.`
          : 'OCR completed, but no readable text was found in the captured frame.',
      };
    } finally {
      fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  public async findText(text: string): Promise<{
    ok: boolean;
    x?: number;
    y?: number;
    matches: VisualTextMatch[];
    message: string;
    error?: string;
  }> {
    const query = (text || '').trim().toLowerCase();
    if (!query) {
      return { ok: false, matches: [], message: 'A visual search text is required.', error: 'missing_text' };
    }
    const reading = await this.readScreenText();
    if (!reading.ok) {
      return { ok: false, matches: [], message: reading.message, error: reading.error };
    }
    const matches = reading.matches.filter((match) =>
      match.text.toLowerCase().includes(query)
    );
    if (matches.length === 0) {
      return {
        ok: false,
        matches,
        message: `Visual OCR did not find '${text}' on screen.`,
        error: 'visual_text_not_found',
      };
    }
    const first = matches[0];
    return {
      ok: true,
      x: Math.round(first.x + first.width / 2),
      y: Math.round(first.y + first.height / 2),
      matches,
      message: `Visual OCR found '${text}' at (${Math.round(first.x + first.width / 2)}, ${Math.round(
        first.y + first.height / 2
      )}).`,
    };
  }

  /**
   * Detect common modal dialog wording from accessibility text or OCR. Used to
   * avoid sending input into an unexpected dialog.
   */
  public detectDialog(text: string): string | null {
    const pattern =
      /\b(?:are you sure|unsaved changes|discard|save changes|do you want to|confirm|overwrite|replace|cancel|delete|permission required|allow|deny)\b/i;
    const match = (text || '').match(pattern);
    return match ? match[0] : null;
  }

  public getStatus(): VisualLayerStatus {
    const captureSupported = this.deps.captureSupported();
    const hasFrame = Boolean(this.lastFrame);
    const limitation = !captureSupported
      ? 'Screen capture is not supported on this platform or session.'
      : !this.ocrReady
        ? 'OCR is unavailable until tesseract is installed; accessibility text is used instead.'
        : !hasFrame
          ? 'No capture frame is currently available; start visual observation to enable OCR.'
          : null;
    return {
      captureSupported,
      captureAvailable: captureSupported && hasFrame,
      ocrAvailable: this.ocrReady,
      lastFrameAt: this.lastFrame?.capturedAt ?? null,
      limitation,
    };
  }
}

import {
  DesktopActionKind,
  DesktopActionSequence,
  DesktopActionStep,
  DesktopTargetWindow,
  ExternalWindowInfo,
} from '../types/desktop';

const CONSEQUENTIAL_REGEX =
  /\b(delete|remove|erase|wipe|unlink|drop|truncate|format|purchase|buy|checkout|pay|order|transfer|send\s+(?:email|mail|message|chat|reply)|submit|publish|deploy|push|merge|reset\s+--hard)\b/i;

/**
 * Pure TypeScript synchronous SHA-256 hex digest matching Node crypto.createHash('sha256')
 * so sequence approval digests can be verified bit-for-bit in the Electron main process.
 */
export function sha256Hex(message: string): string {
  const bytes = new TextEncoder().encode(message);
  const k = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);

  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + k[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }

  return Array.from(h)
    .map((n) => n.toString(16).padStart(8, '0'))
    .join('');
}

export function detectConsequentialStep(step: DesktopActionStep): boolean {
  if (step.isConsequential) return true;
  const combined = `${step.description} ${step.targetLabel} ${step.text || ''} ${step.shortcut || ''} ${step.expectedResult}`;
  if (CONSEQUENTIAL_REGEX.test(combined)) return true;
  const compactShortcut = (step.shortcut || '').toUpperCase().replace(/\s+/g, '');
  if (
    compactShortcut === 'ALT+F4' ||
    compactShortcut === 'CMD+Q' ||
    compactShortcut === 'COMMAND+Q' ||
    compactShortcut === 'SUPER+Q'
  ) {
    return true;
  }
  return false;
}

export function computeCanonicalSequenceDigest(
  sequence: Pick<DesktopActionSequence, 'sequenceId' | 'title' | 'intentSummary' | 'targetWindow' | 'steps'>
): string {
  const canonicalPayload = {
    sequenceId: sequence.sequenceId,
    title: sequence.title,
    intentSummary: sequence.intentSummary,
    targetWindow: {
      appName: sequence.targetWindow.appName,
      processName: sequence.targetWindow.processName || '',
      windowTitle: sequence.targetWindow.windowTitle,
      pid: sequence.targetWindow.pid ?? null,
      hwnd: sequence.targetWindow.hwnd ?? null,
      windowId: sequence.targetWindow.windowId ?? null,
    },
    steps: sequence.steps.map((s) => ({
      stepId: s.stepId,
      kind: s.kind,
      description: s.description,
      targetLabel: s.targetLabel,
      expectedResult: s.expectedResult,
      x: s.x ?? null,
      y: s.y ?? null,
      button: s.button ?? null,
      text: s.text ?? null,
      shortcut: s.shortcut ?? null,
      direction: s.direction ?? null,
      amount: s.amount ?? null,
      targetAppName: s.targetAppName ?? null,
      targetWindowTitle: s.targetWindowTitle ?? null,
      targetPid: s.targetPid ?? null,
      targetHwnd: s.targetHwnd ?? null,
      targetWindowId: s.targetWindowId ?? null,
      isConsequential: Boolean(s.isConsequential),
    })),
  };
  return sha256Hex(JSON.stringify(canonicalPayload));
}

export function buildDesktopActionSequence(input: {
  sequenceId?: string;
  title: string;
  intentSummary: string;
  targetWindow: DesktopTargetWindow;
  steps: DesktopActionStep[];
  ttlSeconds?: number;
  sourceTrust?: 'user_query' | 'untrusted_screen';
}): DesktopActionSequence {
  const now = Date.now();
  const seqId = input.sequenceId || `seq-${now}-${Math.random().toString(36).slice(2, 7)}`;
  const normalizedSteps = input.steps.map((step) => {
    const consequential = detectConsequentialStep(step);
    return {
      ...step,
      isConsequential: consequential,
      consequentialReason:
        step.consequentialReason ||
        (consequential
          ? 'Modifies state, deletes items, sends external data, or performs a sensitive action.'
          : undefined),
    };
  });

  const requiresActionSpecificConfirm = normalizedSteps.some((s) => Boolean(s.isConsequential));

  const base = {
    sequenceId: seqId,
    title: input.title,
    intentSummary: input.intentSummary,
    targetWindow: input.targetWindow,
    steps: normalizedSteps,
  };

  return {
    ...base,
    createdAt: now,
    expiresAt: now + Math.max(15, input.ttlSeconds ?? 120) * 1000,
    sourceTrust: input.sourceTrust ?? 'user_query',
    sequenceDigest: computeCanonicalSequenceDigest(base),
    requiresActionSpecificConfirm,
  };
}

export interface ParsedDesktopCommandPlan {
  steps: DesktopActionStep[];
  explicitTargetApp: string | null;
}

const KNOWN_MULTIWORD_APPS = [
  'Visual Studio Code',
  'Google Chrome',
  'Microsoft Edge',
  'Microsoft Word',
  'File Explorer',
  'Windows Terminal',
  'GNOME Terminal',
  'Text Editor',
  'System Settings',
  'Notepad++',
  'VS Code',
  'Notepad',
  'TextEdit',
  'Finder',
  'Safari',
  'Preview',
  'Notes',
  'iTerm2',
  'Chrome',
  'Edge',
  'Word',
  'Excel',
  'PowerPoint',
  'PowerShell',
  'Explorer',
  'Terminal',
  'Konsole',
  'Dolphin',
  'Nautilus',
  'Files',
  'gedit',
  'Kate',
  'Cursor',
  'PyCharm',
  'Firefox',
];

function stripTargetQualifier(rawClause: string): {
  actionText: string;
  targetApp: string | null;
} {
  const trimmed = rawClause.trim();

  // Handle leading target phrasing: "In Notepad, type Hello World"
  const leadingMatch = trimmed.match(/^(?:in|into|on)\s+([a-zA-Z0-9 .+\-_]+?)\s*,\s*(.+)$/i);
  if (leadingMatch) {
    return {
      targetApp: leadingMatch[1].trim(),
      actionText: leadingMatch[2].trim(),
    };
  }

  // Handle quoted string followed by trailing "in/into/on <App>": Type "Hello in Paris" in Notepad
  const quotedTrailingMatch = trimmed.match(
    /^((?:type|enter text|write)\s+["'][^"']+["'])\s+(?:in|into|on)\s+([a-zA-Z0-9 .+\-_]+)$/i
  );
  if (quotedTrailingMatch) {
    return {
      actionText: quotedTrailingMatch[1].trim(),
      targetApp: quotedTrailingMatch[2].trim(),
    };
  }

  // Match known multi-word apps explicitly first at the end: "... in Visual Studio Code"
  for (const app of KNOWN_MULTIWORD_APPS) {
    const escaped = app.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`^(.+?)\\s+(?:in|into|on)\\s+(${escaped})(?:\\.(?:exe|app))?$`, 'i');
    const match = trimmed.match(re);
    if (match) {
      return {
        actionText: match[1].trim(),
        targetApp: app,
      };
    }
  }

  // Generic trailing target qualifier for Type / Click / Press / Scroll: "... in <AppName>"
  if (/^(?:type|enter text|write|press|shortcut|hotkey|send shortcut|scroll|click|double click|right click)\b/i.test(trimmed)) {
    const genericTrailing = trimmed.match(/^(.+?)\s+(?:in|into|on)\s+([a-zA-Z][a-zA-Z0-9 .+\-_]{1,40})$/i);
    if (genericTrailing) {
      return {
        actionText: genericTrailing[1].trim(),
        targetApp: genericTrailing[2].trim(),
      };
    }
  }

  return {
    actionText: trimmed,
    targetApp: null,
  };
}

function parseSingleActionClause(
  clause: string,
  index: number,
  fallbackTargetLabel: string
): { step: DesktopActionStep; detectedApp: string | null } | null {
  const { actionText: clean, targetApp } = stripTargetQualifier(clause);
  if (!clean) return null;

  const targetAppDisplay = targetApp || fallbackTargetLabel;
  const stepId = `step-${index + 1}`;

  // 1. Switch / Focus / Minimize / Restore Window
  const winMatch = clean.match(
    /^(switch(?:\s+window)?(?:\s+to)?|focus(?:\s+window)?|minimize(?:\s+window)?|restore(?:\s+window)?)\s+(.+)$/i
  );
  if (winMatch) {
    const verb = winMatch[1].toLowerCase();
    const appTarget = winMatch[2].trim().replace(/^["']|["']$/g, '');
    let kind: DesktopActionKind = 'focus_window';
    if (verb.startsWith('switch')) kind = 'switch_window';
    else if (verb.startsWith('minimize')) kind = 'minimize_window';
    else if (verb.startsWith('restore')) kind = 'restore_window';

    return {
      detectedApp: appTarget,
      step: {
        stepId,
        kind,
        description: clean,
        targetLabel: `${appTarget} window`,
        targetAppName: appTarget,
        targetWindowTitle: appTarget,
        expectedResult: `${appTarget} window state updated (${kind.replace('_', ' ')}).`,
      },
    };
  }

  // 2. Keyboard shortcut: "press Ctrl+S" / "shortcut Ctrl+Shift+P" / "hotkey Alt+Tab"
  const hotkeyMatch = clean.match(/^(?:press|shortcut|hotkey|send shortcut)\s+([a-zA-Z0-9+\s]+)$/i);
  if (hotkeyMatch) {
    const shortcut = hotkeyMatch[1].trim().replace(/\s+/g, '');
    return {
      detectedApp: targetApp,
      step: {
        stepId,
        kind: 'hotkey',
        description: `Send shortcut ${shortcut} in ${targetAppDisplay}`,
        targetLabel: `Active control in ${targetAppDisplay}`,
        shortcut,
        expectedResult: `${targetAppDisplay} receives keyboard shortcut ${shortcut}.`,
      },
    };
  }

  // 3. Scroll up/down
  const scrollMatch = clean.match(/^scroll\s+(up|down)(?:\s+(\d+))?$/i);
  if (scrollMatch) {
    const direction = scrollMatch[1].toLowerCase() as 'up' | 'down';
    const amount = scrollMatch[2] ? Math.min(20, Math.max(1, Number(scrollMatch[2]))) : 3;
    return {
      detectedApp: targetApp,
      step: {
        stepId,
        kind: 'scroll',
        description: `Scroll ${direction} (${amount} notches) in ${targetAppDisplay}`,
        targetLabel: `${targetAppDisplay} scrollable pane`,
        direction,
        amount,
        expectedResult: `Viewport in ${targetAppDisplay} scrolls ${direction}.`,
      },
    };
  }

  // 4. Type text (strictly unquoted or clean body after stripping trailing "in <App>")
  const typeMatch = clean.match(/^(?:type|enter text|write)\s+(.+)$/i);
  if (typeMatch) {
    const rawBody = typeMatch[1].trim();
    const unquoted =
      (rawBody.startsWith('"') && rawBody.endsWith('"')) ||
      (rawBody.startsWith("'") && rawBody.endsWith("'"))
        ? rawBody.slice(1, -1)
        : rawBody;
    return {
      detectedApp: targetApp,
      step: {
        stepId,
        kind: 'type_text',
        description: `Type text into ${targetAppDisplay}`,
        targetLabel: `Focused text editor / input in ${targetAppDisplay}`,
        text: unquoted,
        expectedResult: `Exact text "${unquoted}" is entered into ${targetAppDisplay}.`,
      },
    };
  }

  // 5. Mouse click at coordinates
  const clickMatch = clean.match(
    /^(?:(double|right)\s+)?click(?:\s+(.+?))?(?:\s+at)?\s*\(?\s*(\d{1,4})\s*,\s*(\d{1,4})\s*\)?$/i
  );
  if (clickMatch) {
    const button = clickMatch[1]?.toLowerCase() as 'double' | 'right' | undefined;
    const label = (clickMatch[2] || 'Screen coordinate').trim();
    const x = Number(clickMatch[3]);
    const y = Number(clickMatch[4]);
    return {
      detectedApp: targetApp,
      step: {
        stepId,
        kind: 'click',
        description: `${button ? `${button} ` : ''}Click "${label}" at (${x}, ${y}) in ${targetAppDisplay}`,
        targetLabel: `${label} (${targetAppDisplay})`,
        x,
        y,
        button: button || 'left',
        expectedResult: `Target control "${label}" in ${targetAppDisplay} is clicked at (${x}, ${y}).`,
      },
    };
  }

  return null;
}

/**
 * Parse a user desktop command into structured steps and any explicitly requested target app name.
 */
export function parseUserDesktopCommand(commandText: string): ParsedDesktopCommandPlan | null {
  const clean = (commandText || '').trim();
  if (!clean) return null;

  const clauses = clean.split(/\s+(?:then|and then|;)\s+/i);
  let inferredApp: string | null = null;
  const preliminary: Array<{ step: DesktopActionStep; detectedApp: string | null }> = [];

  for (let i = 0; i < clauses.length; i++) {
    const parsed = parseSingleActionClause(clauses[i], i, inferredApp || 'Target Application');
    if (!parsed) {
      return null;
    }
    if (parsed.detectedApp && !inferredApp) {
      inferredApp = parsed.detectedApp;
    }
    preliminary.push(parsed);
  }

  // Re-run with known inferred app name so earlier/later clauses carry consistent labels
  const steps: DesktopActionStep[] = [];
  for (let i = 0; i < clauses.length; i++) {
    const parsed = parseSingleActionClause(clauses[i], i, inferredApp || 'Target Application');
    if (!parsed) return null;
    steps.push(parsed.step);
  }

  if (steps.length === 0) return null;

  return {
    steps,
    explicitTargetApp: inferredApp,
  };
}

/**
 * Bind a parsed action plan to a concrete, verified Windows target window (HWND + PID + title).
 */
export function finalizeSequenceWithTarget(
  plan: ParsedDesktopCommandPlan,
  resolvedWindow: ExternalWindowInfo
): DesktopActionSequence {
  const resolvedWindowId = resolvedWindow.windowId || resolvedWindow.hwnd;
  const targetWindow: DesktopTargetWindow = {
    appName: resolvedWindow.appName,
    processName: resolvedWindow.processName,
    windowTitle: resolvedWindow.windowTitle,
    pid: resolvedWindow.pid,
    hwnd: resolvedWindow.hwnd,
    windowId: resolvedWindowId,
  };

  const boundSteps = plan.steps.map((step) => ({
    ...step,
    targetAppName: step.targetAppName || resolvedWindow.processName || resolvedWindow.appName,
    targetWindowTitle: step.targetWindowTitle || resolvedWindow.windowTitle,
    targetPid: resolvedWindow.pid,
    targetHwnd: resolvedWindow.hwnd,
    targetWindowId: resolvedWindowId,
  }));

  return buildDesktopActionSequence({
    title:
      boundSteps.length === 1
        ? boundSteps[0].description
        : `Multi-step interaction (${boundSteps.length} actions)`,
    intentSummary: `Execute ${boundSteps.length} user-requested desktop action${boundSteps.length > 1 ? 's' : ''} targeting ${resolvedWindow.appName} ("${resolvedWindow.windowTitle}").`,
    targetWindow,
    steps: boundSteps,
    sourceTrust: 'user_query',
  });
}

/**
 * Parse an explicit user desktop interaction instruction into an unapproved proposal
 * locked onto a concrete resolved ExternalWindowInfo. Never falls back to an unverified generic target.
 */
export function proposeActionSequenceFromUserCommand(
  commandText: string,
  resolvedWindow?: ExternalWindowInfo | null
): DesktopActionSequence | null {
  const plan = parseUserDesktopCommand(commandText);
  if (!plan || !resolvedWindow || !resolvedWindow.available) {
    return null;
  }
  return finalizeSequenceWithTarget(plan, resolvedWindow);
}

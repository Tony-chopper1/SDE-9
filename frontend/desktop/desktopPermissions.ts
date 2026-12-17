import * as fs from 'fs';
import * as path from 'path';

/**
 * Central permission gate and audit trail.
 *
 * Restriction, Safe and Turbo retain the same hard security floor:
 * authentication, CAPTCHA, MFA, purchases and security-permission changes are
 * never silently automated. The mode changes how much routine confirmation is
 * requested for ordinary actions.
 */

export type PermissionMode = 'restriction' | 'safe' | 'turbo';

export type PermissionCategory =
  | 'read'
  | 'inspect'
  | 'focus'
  | 'launch'
  | 'close'
  | 'input'
  | 'write'
  | 'overwrite'
  | 'delete'
  | 'message'
  | 'publish'
  | 'purchase'
  | 'install'
  | 'system_settings'
  | 'dangerous_command'
  | 'upload_private'
  | 'security_permissions';

export interface PermissionRequest {
  category: PermissionCategory;
  description: string;
  applicationId?: string;
  target?: string;
  consequential?: boolean;
}

export interface PermissionDecision {
  allowed: boolean;
  approved: boolean;
  requiresConfirmation: boolean;
  mode: PermissionMode;
  reason: string;
  auditId: string;
}

export interface AuditEntry {
  id: string;
  timestamp: number;
  mode: PermissionMode;
  category: PermissionCategory;
  description: string;
  applicationId?: string;
  target?: string;
  decision: 'allowed' | 'denied' | 'approved' | 'rejected';
  reason: string;
}

const BENIGN_CATEGORIES = new Set<PermissionCategory>([
  'read',
  'inspect',
  'focus',
  'launch',
  'close',
  'input',
]);

const ALWAYS_CONFIRM_CATEGORIES = new Set<PermissionCategory>([
  'purchase',
  'install',
  'security_permissions',
  'upload_private',
  'publish',
]);

const RESTRICTION_DENIED = new Set<PermissionCategory>([
  'input',
  'write',
  'overwrite',
  'delete',
  'message',
  'publish',
  'purchase',
  'install',
  'system_settings',
  'dangerous_command',
  'upload_private',
  'security_permissions',
]);

const SECURITY_PROMPT_PATTERN =
  /\b(?:captcha|two[- ]?factor|2fa|mfa|one[- ]?time (?:code|password)|otp|authenticator|passkey|security key|verify (?:your )?identity|enter (?:your )?password|sign[ -]?in|log[ -]?in|login|authentication required|security check)\b/i;

export function detectSecurityPrompt(
  windowTitle: string,
  visibleText = '',
  controlLabels: string[] = []
): string | null {
  const corpus = [windowTitle, visibleText.slice(0, 2000), ...controlLabels.slice(0, 40)]
    .join('\n')
    .toLowerCase();
  const match = corpus.match(SECURITY_PROMPT_PATTERN);
  return match ? match[0] : null;
}

export function isConsequentialCategory(category: PermissionCategory): boolean {
  return !BENIGN_CATEGORIES.has(category);
}

function auditId(): string {
  return `audit_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export class PermissionManager {
  private mode: PermissionMode;
  private readonly audit: AuditEntry[] = [];
  private readonly confirm: (detail: string) => Promise<boolean>;
  private readonly auditFilePath?: string;

  constructor(
    deps: {
      mode?: PermissionMode;
      confirm?: (detail: string) => Promise<boolean>;
      auditFilePath?: string;
    } = {}
  ) {
    this.mode = deps.mode ?? 'safe';
    this.confirm = deps.confirm ?? (async () => false);
    this.auditFilePath = deps.auditFilePath;
  }

  public getMode(): PermissionMode {
    return this.mode;
  }

  public setMode(mode: PermissionMode): PermissionMode {
    if (mode !== 'restriction' && mode !== 'safe' && mode !== 'turbo') {
      throw new Error(`Unsupported permission mode: ${String(mode)}`);
    }
    this.mode = mode;
    return this.mode;
  }

  public classify(request: PermissionRequest): {
    requiresConfirmation: boolean;
    deniedByMode: boolean;
    reason: string;
  } {
    const consequential =
      request.consequential ?? isConsequentialCategory(request.category);

    if (this.mode === 'restriction' && RESTRICTION_DENIED.has(request.category)) {
      return {
        requiresConfirmation: false,
        deniedByMode: true,
        reason: `Restriction mode does not allow '${request.category}' actions.`,
      };
    }

    if (
      this.mode === 'turbo' &&
      !ALWAYS_CONFIRM_CATEGORIES.has(request.category)
    ) {
      return {
        requiresConfirmation: false,
        deniedByMode: false,
        reason: 'Turbo mode auto-approves this action; it is recorded in the audit trail.',
      };
    }

    if (ALWAYS_CONFIRM_CATEGORIES.has(request.category)) {
      return {
        requiresConfirmation: true,
        deniedByMode: false,
        reason: 'This category always requires explicit confirmation.',
      };
    }

    if (this.mode === 'safe' && consequential) {
      return {
        requiresConfirmation: true,
        deniedByMode: false,
        reason: 'Safe mode requires confirmation for consequential actions.',
      };
    }

    return {
      requiresConfirmation: false,
      deniedByMode: false,
      reason: BENIGN_CATEGORIES.has(request.category)
        ? 'Low-risk action allowed by the current mode.'
        : 'Action allowed by the current mode.',
    };
  }

  public async request(request: PermissionRequest): Promise<PermissionDecision> {
    const classification = this.classify(request);
    const id = auditId();

    if (classification.deniedByMode) {
      const decision: PermissionDecision = {
        allowed: false,
        approved: false,
        requiresConfirmation: false,
        mode: this.mode,
        reason: classification.reason,
        auditId: id,
      };
      this.record(request, id, 'denied', classification.reason);
      return decision;
    }

    if (classification.requiresConfirmation) {
      const detail = [
        request.description,
        request.target ? `Target: ${request.target}` : '',
        `Mode: ${this.mode}`,
        `Category: ${request.category}`,
      ]
        .filter(Boolean)
        .join('\n');
      let approved = false;
      try {
        approved = await this.confirm(detail);
      } catch {
        approved = false;
      }
      const reason = approved
        ? 'Approved by the user.'
        : 'The user rejected the confirmation prompt.';
      this.record(request, id, approved ? 'approved' : 'rejected', reason);
      return {
        allowed: approved,
        approved,
        requiresConfirmation: true,
        mode: this.mode,
        reason,
        auditId: id,
      };
    }

    this.record(request, id, 'allowed', classification.reason);
    return {
      allowed: true,
      approved: false,
      requiresConfirmation: false,
      mode: this.mode,
      reason: classification.reason,
      auditId: id,
    };
  }

  public recordOutcome(
    request: PermissionRequest,
    decision: PermissionDecision,
    succeeded: boolean,
    message: string
  ): void {
    const entry: AuditEntry = {
      id: decision.auditId,
      timestamp: Date.now(),
      mode: this.mode,
      category: request.category,
      description: request.description,
      applicationId: request.applicationId,
      target: request.target,
      decision: succeeded ? (decision.approved ? 'approved' : 'allowed') : 'denied',
      reason: message.slice(0, 500),
    };
    this.audit.push(entry);
    this.trim();
    this.persist(entry);
  }

  private record(
    request: PermissionRequest,
    id: string,
    decision: AuditEntry['decision'],
    reason: string
  ): void {
    const entry: AuditEntry = {
      id,
      timestamp: Date.now(),
      mode: this.mode,
      category: request.category,
      description: request.description.slice(0, 500),
      applicationId: request.applicationId,
      target: request.target,
      decision,
      reason: reason.slice(0, 500),
    };
    this.audit.push(entry);
    this.trim();
    this.persist(entry);
  }

  private trim(): void {
    if (this.audit.length > 2000) {
      this.audit.splice(0, this.audit.length - 2000);
    }
  }

  private persist(entry: AuditEntry): void {
    if (!this.auditFilePath) return;
    try {
      fs.mkdirSync(path.dirname(this.auditFilePath), { recursive: true });
      fs.appendFileSync(this.auditFilePath, `${JSON.stringify(entry)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
    } catch {
      // Audit persistence must never break an action; the in-memory trail remains.
    }
  }

  public getAuditTrail(limit = 100): AuditEntry[] {
    return this.audit.slice(-Math.max(1, limit));
  }

  public clearAuditTrail(): void {
    this.audit.length = 0;
  }
}

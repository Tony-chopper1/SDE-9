import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, type ChildProcess } from 'child_process';

export type DesktopFileActionType =
  | 'open_path'
  | 'create_file'
  | 'create_folder'
  | 'write_file'
  | 'read_path'
  | 'delete_path';

export interface DesktopFileOperationResult {
  ok: boolean;
  message: string;
  resolvedPath?: string;
  targetKind?: 'file' | 'folder';
  content?: string;
  entries?: Array<{ name: string; kind: 'file' | 'folder' }>;
  requiresPermission?: boolean;
  deleteToken?: string;
  itemCount?: number;
  error?: string;
}

interface PendingDeleteEntry {
  targetPath: string;
  targetKind: 'file' | 'folder';
  expiresAt: number;
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.venv',
  'venv',
  '__pycache__',
  '.cache',
  'dist',
  'build',
  '.next',
]);

export type SpawnOpenFn = (
  command: string,
  args: string[],
  options: { detached: boolean; stdio: 'ignore' }
) => ChildProcess | null;

export function cleanPathQuery(raw: string): string {
  return (raw || '')
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/^(?:the|my)\s+/i, '')
    .replace(/\s+(?:folder|directory|dir|file)$/i, '')
    .trim();
}

export function isPathInsideRoots(candidate: string, allowedRoots: string[]): boolean {
  const resolved = path.resolve(candidate);
  return allowedRoots.some((root) => {
    const resolvedRoot = path.resolve(root);
    return resolved === resolvedRoot || resolved.startsWith(resolvedRoot + path.sep);
  });
}

export function isProtectedDirectory(resolvedPath: string, homeDir: string): boolean {
  const norm = path.resolve(resolvedPath);
  const protectedSet = new Set([
    path.resolve('/'),
    path.resolve(homeDir),
    path.resolve(homeDir, 'Desktop'),
    path.resolve(homeDir, 'Documents'),
    path.resolve(homeDir, 'Downloads'),
    path.resolve(homeDir, 'Pictures'),
    path.resolve(homeDir, 'Videos'),
    path.resolve(homeDir, 'Music'),
  ]);
  return protectedSet.has(norm);
}

function searchDirectoryBFS(
  rootDirs: string[],
  needleLower: string,
  maxDepth = 2
): string | null {
  const needleCompact = needleLower.replace(/[\s_-]+/g, '');
  let fuzzyMatch: string | null = null;
  const visited = new Set<string>();
  const queue: Array<{ dir: string; depth: number }> = rootDirs.map((d) => ({ dir: d, depth: 0 }));

  while (queue.length > 0) {
    const current = queue.shift()!;
    const resolvedDir = path.resolve(current.dir);
    if (visited.has(resolvedDir) || !fs.existsSync(resolvedDir)) continue;
    visited.add(resolvedDir);

    let items: fs.Dirent[] = [];
    try {
      items = fs.readdirSync(resolvedDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const item of items) {
      if (item.name.startsWith('.') && !needleLower.startsWith('.')) continue;
      const fullPath = path.join(resolvedDir, item.name);
      const nameLower = item.name.toLowerCase();
      const nameCompact = nameLower.replace(/[\s_-]+/g, '');

      if (nameLower === needleLower) {
        return fullPath;
      }
      if (!fuzzyMatch && (nameCompact === needleCompact || nameLower.includes(needleLower))) {
        fuzzyMatch = fullPath;
      }

      if (item.isDirectory() && current.depth < maxDepth && !SKIP_DIRS.has(item.name)) {
        queue.push({ dir: fullPath, depth: current.depth + 1 });
      }
    }
  }

  return fuzzyMatch;
}

export class DesktopFileManager {
  private readonly homeDir: string;
  private readonly allowedRoots: string[];
  private readonly platform: NodeJS.Platform;
  private readonly spawnFn: SpawnOpenFn;
  private readonly openPathFn?: (targetPath: string) => Promise<string>;
  private readonly pendingDeletes = new Map<string, PendingDeleteEntry>();

  constructor(deps: {
    homeDir?: string;
    allowedRoots?: string[];
    platform?: NodeJS.Platform;
    spawnFn?: SpawnOpenFn;
    openPathFn?: (targetPath: string) => Promise<string>;
  } = {}) {
    this.homeDir = path.resolve(deps.homeDir ?? os.homedir());
    this.allowedRoots = (deps.allowedRoots ?? [this.homeDir, os.tmpdir()]).map((r) => path.resolve(r));
    this.platform = deps.platform ?? process.platform;
    this.spawnFn =
      deps.spawnFn ??
      ((command, args, options) => {
        const child = spawn(command, args, options);
        child.unref();
        return child;
      });
    this.openPathFn = deps.openPathFn;
  }

  private getDefaultSearchRoots(): string[] {
    return [
      this.homeDir,
      path.join(this.homeDir, 'Desktop'),
      path.join(this.homeDir, 'Documents'),
      path.join(this.homeDir, 'Downloads'),
      path.join(this.homeDir, 'others'),
      path.join(this.homeDir, 'Projects'),
    ];
  }

  private resolveDirectoryHint(rawHint?: string | null): string | null {
    const cleaned = cleanPathQuery(rawHint || '');
    if (!cleaned) return null;
    if (cleaned.startsWith('~/')) {
      return path.resolve(this.homeDir, cleaned.slice(2));
    }
    if (path.isAbsolute(cleaned)) {
      return path.resolve(cleaned);
    }
    const lower = cleaned.toLowerCase();
    const shortcuts: Record<string, string> = {
      desktop: path.join(this.homeDir, 'Desktop'),
      documents: path.join(this.homeDir, 'Documents'),
      downloads: path.join(this.homeDir, 'Downloads'),
      others: path.join(this.homeDir, 'others'),
      home: this.homeDir,
    };
    if (shortcuts[lower]) {
      return shortcuts[lower];
    }
    return searchDirectoryBFS(this.getDefaultSearchRoots(), lower, 2);
  }

  public resolveExistingPath(rawQuery: string, parentHint?: string | null): string | null {
    const trimmed = (rawQuery || '').trim().replace(/^["'`]+|["'`]+$/g, '');
    if (!trimmed) return null;

    const candidates: string[] = [];
    const cleaned = cleanPathQuery(trimmed);

    for (const q of [trimmed, cleaned]) {
      if (!q) continue;
      if (q === '~') {
        candidates.push(this.homeDir);
      } else if (q.startsWith('~/')) {
        candidates.push(path.resolve(this.homeDir, q.slice(2)));
      } else if (path.isAbsolute(q)) {
        candidates.push(path.resolve(q));
      } else {
        if (parentHint) {
          const base = this.resolveDirectoryHint(parentHint);
          if (base) candidates.push(path.resolve(base, q));
        }
        candidates.push(path.resolve(this.homeDir, q));
        candidates.push(path.resolve(this.homeDir, 'Desktop', q));
        candidates.push(path.resolve(this.homeDir, 'others', q));
        candidates.push(path.resolve(this.homeDir, 'Documents', q));
        candidates.push(path.resolve(this.homeDir, 'Downloads', q));
      }
    }

    for (const c of candidates) {
      if (isPathInsideRoots(c, this.allowedRoots) && fs.existsSync(c)) {
        return c;
      }
    }

    if (cleaned) {
      const searched = searchDirectoryBFS(this.getDefaultSearchRoots(), cleaned.toLowerCase(), 2);
      if (searched && isPathInsideRoots(searched, this.allowedRoots) && fs.existsSync(searched)) {
        return searched;
      }
    }

    return null;
  }

  public resolveDestinationPath(rawQuery: string, parentHint?: string | null): string | null {
    const existing = this.resolveExistingPath(rawQuery, parentHint);
    if (existing) return existing;

    const cleaned = (rawQuery || '')
      .trim()
      .replace(/^["'`]+|["'`]+$/g, '')
      .replace(/\s+(?:folder|directory|file)$/i, '')
      .trim();
    if (!cleaned || /[\r\n\0]/.test(cleaned)) return null;

    let target: string;
    if (cleaned.startsWith('~/')) {
      target = path.resolve(this.homeDir, cleaned.slice(2));
    } else if (path.isAbsolute(cleaned)) {
      target = path.resolve(cleaned);
    } else if (parentHint) {
      const parentResolved = this.resolveDirectoryHint(parentHint) ?? path.join(this.homeDir, 'Desktop');
      target = path.resolve(parentResolved, cleaned);
    } else {
      const desktopDir = path.join(this.homeDir, 'Desktop');
      const baseDir = fs.existsSync(desktopDir) ? desktopDir : this.homeDir;
      target = path.resolve(baseDir, cleaned);
    }

    if (!isPathInsideRoots(target, this.allowedRoots)) {
      return null;
    }
    return target;
  }

  public async openPath(rawQuery: string, parentHint?: string | null): Promise<DesktopFileOperationResult> {
    const resolved = this.resolveExistingPath(rawQuery, parentHint);
    if (!resolved) {
      return {
        ok: false,
        message: `Could not find file or folder '${rawQuery}'.`,
        error: 'path_not_found',
      };
    }

    const stat = fs.statSync(resolved);
    const kind: 'file' | 'folder' = stat.isDirectory() ? 'folder' : 'file';

    try {
      if (this.openPathFn) {
        const errMsg = await this.openPathFn(resolved);
        if (errMsg) {
          return { ok: false, message: errMsg, resolvedPath: resolved, targetKind: kind, error: 'open_failed' };
        }
      } else {
        const cmd = this.platform === 'darwin' ? 'open' : 'xdg-open';
        this.spawnFn(cmd, [resolved], { detached: true, stdio: 'ignore' });
      }
      return {
        ok: true,
        message: `Opened ${kind} '${path.basename(resolved)}' (${resolved}).`,
        resolvedPath: resolved,
        targetKind: kind,
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : 'Failed to open path.',
        resolvedPath: resolved,
        targetKind: kind,
        error: 'open_failed',
      };
    }
  }

  public createPath(params: {
    targetType: 'file' | 'folder';
    pathQuery: string;
    parentDir?: string | null;
    content?: string | null;
  }): DesktopFileOperationResult {
    const target = this.resolveDestinationPath(params.pathQuery, params.parentDir);
    if (!target) {
      return {
        ok: false,
        message: `Refused to create '${params.pathQuery}': invalid or restricted path outside home directory.`,
        error: 'restricted_path',
      };
    }

    try {
      if (params.targetType === 'folder') {
        if (fs.existsSync(target) && !fs.statSync(target).isDirectory()) {
          return {
            ok: false,
            message: `A file already exists at ${target}.`,
            error: 'already_exists_as_file',
          };
        }
        fs.mkdirSync(target, { recursive: true });
        return {
          ok: true,
          message: `Created folder '${path.basename(target)}' at ${target}.`,
          resolvedPath: target,
          targetKind: 'folder',
        };
      }

      if (fs.existsSync(target)) {
        if (fs.statSync(target).isDirectory()) {
          return {
            ok: false,
            message: `A folder already exists at ${target}.`,
            error: 'already_exists_as_folder',
          };
        }
        if (params.content === undefined || params.content === null) {
          return {
            ok: true,
            message: `File '${path.basename(target)}' already exists at ${target}.`,
            resolvedPath: target,
            targetKind: 'file',
          };
        }
      }

      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, params.content ?? '', 'utf8');
      return {
        ok: true,
        message: `Created file '${path.basename(target)}' at ${target}.`,
        resolvedPath: target,
        targetKind: 'file',
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : 'Failed to create path.',
        error: 'create_failed',
      };
    }
  }

  public writeFile(params: {
    pathQuery: string;
    parentDir?: string | null;
    content: string;
    append?: boolean;
  }): DesktopFileOperationResult {
    const text = typeof params.content === 'string' ? params.content : '';
    if (Buffer.byteLength(text, 'utf8') > 2 * 1024 * 1024) {
      return {
        ok: false,
        message: 'Refused to write more than 2MB in a single file operation.',
        error: 'payload_too_large',
      };
    }

    const target = this.resolveDestinationPath(params.pathQuery, params.parentDir);
    if (!target) {
      return {
        ok: false,
        message: `Refused to write '${params.pathQuery}': invalid or restricted path.`,
        error: 'restricted_path',
      };
    }

    if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
      return {
        ok: false,
        message: `'${path.basename(target)}' is a folder, not a file.`,
        error: 'is_directory',
      };
    }

    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (params.append && fs.existsSync(target)) {
        const existing = fs.readFileSync(target, 'utf8');
        const separator = existing && !existing.endsWith('\n') ? '\n' : '';
        fs.writeFileSync(target, `${existing}${separator}${text}`, 'utf8');
      } else {
        fs.writeFileSync(target, text, 'utf8');
      }
      return {
        ok: true,
        message: `${params.append ? 'Appended to' : 'Wrote'} '${path.basename(target)}' at ${target}.`,
        resolvedPath: target,
        targetKind: 'file',
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : 'Failed to write file.',
        error: 'write_failed',
      };
    }
  }

  public readPath(rawQuery: string, parentHint?: string | null): DesktopFileOperationResult {
    const resolved = this.resolveExistingPath(rawQuery, parentHint);
    if (!resolved) {
      return {
        ok: false,
        message: `Could not find file or folder '${rawQuery}'.`,
        error: 'path_not_found',
      };
    }

    try {
      const stat = fs.statSync(resolved);
      if (stat.isDirectory()) {
        const rawEntries = fs.readdirSync(resolved, { withFileTypes: true }).slice(0, 60);
        const entries = rawEntries.map((e) => ({
          name: e.name,
          kind: (e.isDirectory() ? 'folder' : 'file') as 'file' | 'folder',
        }));
        const preview = entries
          .slice(0, 12)
          .map((e) => `${e.kind === 'folder' ? '[dir]' : '[file]'} ${e.name}`)
          .join(', ');
        return {
          ok: true,
          message: `Folder '${path.basename(resolved)}' has ${entries.length} item(s)${preview ? `: ${preview}` : '.'}`,
          resolvedPath: resolved,
          targetKind: 'folder',
          entries,
        };
      }

      const content = fs.readFileSync(resolved, 'utf8').slice(0, 16000);
      return {
        ok: true,
        message: `Read '${path.basename(resolved)}' (${content.length} chars).`,
        resolvedPath: resolved,
        targetKind: 'file',
        content,
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : 'Failed to read path.',
        resolvedPath: resolved,
        error: 'read_failed',
      };
    }
  }

  public prepareDelete(rawQuery: string, parentHint?: string | null): DesktopFileOperationResult {
    const resolved = this.resolveExistingPath(rawQuery, parentHint);
    if (!resolved) {
      return {
        ok: false,
        message: `Could not find '${rawQuery}' to delete.`,
        error: 'path_not_found',
      };
    }

    if (!isPathInsideRoots(resolved, this.allowedRoots) || isProtectedDirectory(resolved, this.homeDir)) {
      return {
        ok: false,
        message: `Refused to delete protected system or top-level folder: ${resolved}`,
        resolvedPath: resolved,
        error: 'protected_path',
      };
    }

    const stat = fs.statSync(resolved);
    const kind: 'file' | 'folder' = stat.isDirectory() ? 'folder' : 'file';
    let itemCount = 0;
    if (kind === 'folder') {
      try {
        itemCount = fs.readdirSync(resolved).length;
      } catch {
        itemCount = 0;
      }
    }

    const token = crypto.randomBytes(16).toString('hex');
    this.pendingDeletes.set(token, {
      targetPath: resolved,
      targetKind: kind,
      expiresAt: Date.now() + 120_000,
    });

    return {
      ok: true,
      requiresPermission: true,
      deleteToken: token,
      resolvedPath: resolved,
      targetKind: kind,
      itemCount,
      message: `Confirm permanent delete of ${kind} '${path.basename(resolved)}' (${resolved})${
        kind === 'folder' ? ` containing ${itemCount} item(s)` : ''
      }.`,
    };
  }

  public confirmDelete(deleteToken: string): DesktopFileOperationResult {
    const approval = this.takeDeleteApproval(deleteToken);
    if (!approval.ok) return approval;

    try {
      fs.rmSync(approval.resolvedPath, {
        recursive: approval.targetKind === 'folder',
        force: false,
      });
      return {
        ok: true,
        message: `Deleted ${approval.targetKind} '${path.basename(approval.resolvedPath)}'.`,
        resolvedPath: approval.resolvedPath,
        targetKind: approval.targetKind,
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : 'Failed to delete path.',
        resolvedPath: approval.resolvedPath,
        error: 'delete_failed',
      };
    }
  }

  public takeDeleteApproval(
    deleteToken: string
  ):
    | { ok: true; resolvedPath: string; targetKind: 'file' | 'folder' }
    | { ok: false; message: string; error: string; resolvedPath?: string } {
    const entry = this.pendingDeletes.get(deleteToken);
    if (!entry) {
      return {
        ok: false,
        message: 'Delete confirmation token is missing or invalid.',
        error: 'invalid_token',
      };
    }
    this.pendingDeletes.delete(deleteToken);

    if (Date.now() > entry.expiresAt) {
      return {
        ok: false,
        message: 'Delete confirmation expired. Ask again before deleting.',
        error: 'token_expired',
      };
    }

    if (!isPathInsideRoots(entry.targetPath, this.allowedRoots) || isProtectedDirectory(entry.targetPath, this.homeDir)) {
      return {
        ok: false,
        message: 'Protected path cannot be deleted.',
        error: 'protected_path',
      };
    }

    if (!fs.existsSync(entry.targetPath)) {
      return {
        ok: false,
        message: `Path no longer exists: ${entry.targetPath}`,
        error: 'path_not_found',
      };
    }

    return {
      ok: true,
      resolvedPath: entry.targetPath,
      targetKind: entry.targetKind,
    };
  }

  public cancelDelete(deleteToken?: string): { cancelled: boolean } {
    if (deleteToken) {
      return { cancelled: this.pendingDeletes.delete(deleteToken) };
    }
    this.pendingDeletes.clear();
    return { cancelled: true };
  }
}

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';

import { DesktopFileManager, isPathInsideRoots, isProtectedDirectory } from './desktopFiles';
import type { PermissionManager } from './desktopPermissions';

/**
 * Universal file-system engine.
 *
 * The engine performs reliable filesystem operations directly (Layer 1) and
 * verifies every mutation afterwards. Graphical file-manager interaction is a
 * separate adapter concern and is only used when a task explicitly needs it.
 */

export type UniversalFileActionType =
  | 'create_file'
  | 'create_folder'
  | 'read_path'
  | 'edit_file'
  | 'rename_path'
  | 'move_path'
  | 'copy_path'
  | 'delete_path'
  | 'search_files'
  | 'stat_path'
  | 'list_directory'
  | 'open_with_default'
  | 'open_in_file_manager'
  | 'extract_text';

export interface FileSearchMatch {
  path: string;
  name: string;
  kind: 'file' | 'folder';
  size: number;
  modifiedAt: number;
}

export interface FileMetadata {
  path: string;
  name: string;
  kind: 'file' | 'folder';
  size: number;
  modifiedAt: number;
  createdAt: number;
  mode: number;
  itemCount?: number;
  extension: string;
}

export interface FileEntrySummary {
  name: string;
  kind: 'file' | 'folder';
  size: number;
  modifiedAt: number;
}

export interface FileChangeSnapshot {
  root: string;
  capturedAt: number;
  entries: Record<string, { size: number; modifiedAt: number; kind: 'file' | 'folder' }>;
}

export interface FileChangeDiff {
  added: string[];
  modified: string[];
  removed: string[];
}

export interface UniversalFileOperation {
  type: UniversalFileActionType;
  pathQuery?: string;
  parentDir?: string | null;
  destination?: string | null;
  newName?: string | null;
  content?: string | null;
  append?: boolean;
  overwrite?: boolean;
  recursive?: boolean;
  query?: string | null;
  maxDepth?: number;
  maxResults?: number;
}

export interface UniversalFileResult {
  ok: boolean;
  message: string
  resolvedPath?: string;
  destinationPath?: string;
  targetKind?: 'file' | 'folder';
  content?: string;
  entries?: FileEntrySummary[];
  matches?: FileSearchMatch[];
  metadata?: FileMetadata;
  snapshot?: FileChangeSnapshot;
  diff?: FileChangeDiff;
  requiresPermission?: boolean;
  verified?: boolean;
  error?: string;
}

const MAX_READ_BYTES = 2 * 1024 * 1024;
const SEARCH_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.venv',
  'venv',
  '__pycache__',
  '.cache',
  'dist',
  'dist-desktop',
  'build',
  'release',
  'snap',
]);

export type FileCommandRunner = (
  command: string,
  args: string[],
  options?: { cwd?: string; timeoutMs?: number }
) => Promise<{ ok: boolean; stdout: string; stderr: string; error?: string }>;

function defaultCommandRunner(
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
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
        if (stdout.length > 400_000) stdout = stdout.slice(0, 400_000);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
        if (stderr.length > 40_000) stderr = stderr.slice(0, 40_000);
      });
      child.on('error', (error) => {
        finish({ ok: false, stdout, stderr, error: error.message });
      });
      child.on('close', (code) => {
        finish({ ok: code === 0, stdout, stderr });
      });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish({ ok: false, stdout, stderr, error: 'command_timed_out' });
      }, options.timeoutMs ?? 30_000);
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

export class UniversalFileSystemEngine {
  private readonly homeDir: string;
  private readonly allowedRoots: string[];
  private readonly fileManager: DesktopFileManager;
  private readonly runCommand: FileCommandRunner;
  private readonly openWithDefaultFn?: (targetPath: string) => Promise<{ ok: boolean; message: string }>;
  private readonly openInFileManagerFn?: (
    directoryPath: string
  ) => Promise<{ ok: boolean; message: string }>;

  constructor(
    deps: {
      homeDir?: string;
      allowedRoots?: string[];
      fileManager?: DesktopFileManager;
      runCommand?: FileCommandRunner;
      openWithDefault?: (targetPath: string) => Promise<{ ok: boolean; message: string }>;
      openInFileManager?: (directoryPath: string) => Promise<{ ok: boolean; message: string }>;
    } = {},
    private readonly permissions?: PermissionManager
  ) {
    this.homeDir = path.resolve(deps.homeDir ?? os.homedir());
    this.allowedRoots = (deps.allowedRoots ?? [this.homeDir, os.tmpdir()]).map((root) => path.resolve(root));
    this.fileManager =
      deps.fileManager ?? new DesktopFileManager({ homeDir: this.homeDir, allowedRoots: this.allowedRoots });
    this.runCommand = deps.runCommand ?? defaultCommandRunner;
    this.openWithDefaultFn = deps.openWithDefault;
    this.openInFileManagerFn = deps.openInFileManager;
  }

  public getHomeDir(): string {
    return this.homeDir;
  }

  public resolveExisting(rawQuery: string, parentDir?: string | null): string | null {
    const resolved = this.fileManager.resolveExistingPath(rawQuery, parentDir);
    if (resolved && this.isAllowed(resolved)) return resolved;
    return null;
  }

  public resolveDestination(rawQuery: string, parentDir?: string | null): string | null {
    const resolved = this.fileManager.resolveDestinationPath(rawQuery, parentDir);
    if (resolved && this.isAllowed(resolved)) return resolved;
    return null;
  }

  private isAllowed(candidate: string): boolean {
    return isPathInsideRoots(path.resolve(candidate), this.allowedRoots);
  }

  private async authorize(
    category: 'write' | 'overwrite' | 'delete',
    description: string,
    target: string
  ): Promise<UniversalFileResult | null> {
    if (!this.permissions) return null;
    const decision = await this.permissions.request({
      category,
      description,
      target,
    });
    if (decision.allowed) return null;
    return {
      ok: false,
      message: decision.reason,
      resolvedPath: target,
      requiresPermission: true,
      error: decision.requiresConfirmation ? 'permission_rejected' : 'permission_denied',
    };
  }

  private verifyFile(target: string, expectedContent?: string): boolean {
    try {
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return false;
      if (expectedContent === undefined) return true;
      return fs.readFileSync(target, 'utf8') === expectedContent;
    } catch {
      return false;
    }
  }

  private verifyDirectory(target: string): boolean {
    try {
      return fs.existsSync(target) && fs.statSync(target).isDirectory();
    } catch {
      return false;
    }
  }

  public async execute(operation: UniversalFileOperation): Promise<UniversalFileResult> {
    try {
      switch (operation.type) {
        case 'create_file':
          return await this.createFile(operation);
        case 'create_folder':
          return await this.createDirectory(operation);
        case 'read_path':
          return this.readPath(operation);
        case 'edit_file':
          return await this.editFile(operation);
        case 'rename_path':
          return await this.renamePath(operation);
        case 'move_path':
        case 'copy_path':
          return await this.transferPath(operation);
        case 'delete_path':
          return await this.deletePath(operation);
        case 'search_files':
          return this.searchFiles(operation);
        case 'stat_path':
          return this.statPath(operation);
        case 'list_directory':
          return this.listDirectory(operation);
        case 'open_with_default':
          return await this.openWithDefault(operation);
        case 'open_in_file_manager':
          return await this.openInFileManager(operation);
        case 'extract_text':
          return await this.extractText(operation);
        default:
          return {
            ok: false,
            message: `Unsupported file action: ${String(operation.type)}`,
            error: 'unsupported_type',
          };
      }
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : 'File operation failed.',
        error: 'file_operation_failed',
      };
    }
  }

  private async createFile(operation: UniversalFileOperation): Promise<UniversalFileResult> {
    const target = this.resolveDestination(operation.pathQuery || '', operation.parentDir);
    if (!target) {
      return {
        ok: false,
        message: `Refused to create '${operation.pathQuery || ''}': path is outside the allowed workspace.`,
        error: 'restricted_path',
      };
    }
    const exists = fs.existsSync(target);
    if (exists && !fs.statSync(target).isFile()) {
      return { ok: false, message: `${target} is a folder.`, resolvedPath: target, error: 'is_directory' };
    }
    if (exists && !operation.overwrite && operation.content === undefined) {
      return {
        ok: true,
        message: `File already exists at ${target}.`,
        resolvedPath: target,
        targetKind: 'file',
        verified: true,
      };
    }
    if (exists && !operation.overwrite) {
      return {
        ok: false,
        message: `File already exists at ${target}. Overwriting requires explicit overwrite permission.`,
        resolvedPath: target,
        error: 'already_exists',
      };
    }
    const denied = await this.authorize(
      exists ? 'overwrite' : 'write',
      `${exists ? 'Overwrite' : 'Create'} file: ${target}`,
      target
    );
    if (denied) return denied;

    const content = operation.content ?? '';
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
    const verified = this.verifyFile(target, content);
    return {
      ok: verified,
      message: verified
        ? `Created file ${path.basename(target)} at ${target}.`
        : `File write could not be verified at ${target}.`,
      resolvedPath: target,
      targetKind: 'file',
      verified,
      error: verified ? undefined : 'verification_failed',
    };
  }

  private async createDirectory(operation: UniversalFileOperation): Promise<UniversalFileResult> {
    const target = this.resolveDestination(operation.pathQuery || '', operation.parentDir);
    if (!target) {
      return {
        ok: false,
        message: `Refused to create folder '${operation.pathQuery || ''}': path is outside the allowed workspace.`,
        error: 'restricted_path',
      };
    }
    if (fs.existsSync(target) && !fs.statSync(target).isDirectory()) {
      return { ok: false, message: `A file exists at ${target}.`, resolvedPath: target, error: 'already_exists_as_file' };
    }
    if (!fs.existsSync(target)) {
      const denied = await this.authorize('write', `Create folder: ${target}`, target);
      if (denied) return denied;
    }
    fs.mkdirSync(target, { recursive: true });
    const verified = this.verifyDirectory(target);
    return {
      ok: verified,
      message: verified
        ? `Created folder ${path.basename(target)} at ${target}.`
        : `Folder creation could not be verified at ${target}.`,
      resolvedPath: target,
      targetKind: 'folder',
      verified,
      error: verified ? undefined : 'verification_failed',
    };
  }

  private readPath(operation: UniversalFileOperation): UniversalFileResult {
    const resolved = this.resolveExisting(operation.pathQuery || '', operation.parentDir);
    if (!resolved) {
      return {
        ok: false,
        message: `Could not find '${operation.pathQuery || ''}'.`,
        error: 'path_not_found',
      };
    }
    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) {
      return this.listDirectory({ ...operation, pathQuery: resolved });
    }
    if (stat.size > MAX_READ_BYTES) {
      return {
        ok: false,
        message: `File is too large to read in one operation (${stat.size} bytes).`,
        resolvedPath: resolved,
        error: 'payload_too_large',
      };
    }
    const content = fs.readFileSync(resolved, 'utf8');
    return {
      ok: true,
      message: `Read ${path.basename(resolved)} (${content.length} characters).`,
      resolvedPath: resolved,
      targetKind: 'file',
      content,
      verified: true,
    };
  }

  private async editFile(operation: UniversalFileOperation): Promise<UniversalFileResult> {
    const target = this.resolveExisting(operation.pathQuery || '', operation.parentDir);
    if (!target) {
      return {
        ok: false,
        message: `Could not find '${operation.pathQuery || ''}' to edit.`,
        error: 'path_not_found',
      };
    }
    if (!fs.statSync(target).isFile()) {
      return { ok: false, message: `${target} is not a file.`, resolvedPath: target, error: 'is_directory' };
    }
    const denied = await this.authorize('overwrite', `Edit file: ${target}`, target);
    if (denied) return denied;

    const text = operation.content ?? '';
    const existing = fs.readFileSync(target, 'utf8');
    const next = operation.append
      ? `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}${text}`
      : text;
    fs.writeFileSync(target, next, 'utf8');
    const verified = this.verifyFile(target, next);
    return {
      ok: verified,
      message: verified
        ? `${operation.append ? 'Appended to' : 'Updated'} ${path.basename(target)}.`
        : `Edit could not be verified at ${target}.`,
      resolvedPath: target,
      targetKind: 'file',
      verified,
      error: verified ? undefined : 'verification_failed',
    };
  }

  private async renamePath(operation: UniversalFileOperation): Promise<UniversalFileResult> {
    const source = this.resolveExisting(operation.pathQuery || '', operation.parentDir);
    const newName = (operation.newName || '').trim();
    if (!source) {
      return { ok: false, message: `Could not find '${operation.pathQuery || ''}' to rename.`, error: 'path_not_found' };
    }
    if (!newName || /[\\/\0\r\n]/.test(newName) || newName === '.' || newName === '..') {
      return { ok: false, message: 'A safe new file or folder name is required.', error: 'invalid_name' };
    }
    const destination = path.join(path.dirname(source), newName);
    if (!this.isAllowed(destination)) {
      return { ok: false, message: 'Rename destination is outside the allowed workspace.', error: 'restricted_path' };
    }
    if (fs.existsSync(destination)) {
      return { ok: false, message: `Destination already exists: ${destination}`, error: 'destination_exists' };
    }
    const denied = await this.authorize('overwrite', `Rename ${source} to ${newName}`, destination);
    if (denied) return denied;
    fs.renameSync(source, destination);
    const verified = fs.existsSync(destination) && !fs.existsSync(source);
    return {
      ok: verified,
      message: verified ? `Renamed to ${newName}.` : 'Rename could not be verified.',
      resolvedPath: destination,
      targetKind: fs.statSync(destination).isDirectory() ? 'folder' : 'file',
      verified,
      error: verified ? undefined : 'verification_failed',
    };
  }

  private async transferPath(operation: UniversalFileOperation): Promise<UniversalFileResult> {
    const source = this.resolveExisting(operation.pathQuery || '', operation.parentDir);
    if (!source) {
      return { ok: false, message: `Could not find '${operation.pathQuery || ''}'.`, error: 'path_not_found' };
    }
    const destinationRaw = (operation.destination || '').trim();
    if (!destinationRaw) {
      return { ok: false, message: 'A destination path is required.', error: 'missing_destination' };
    }
    let destination = this.resolveDestination(destinationRaw, operation.parentDir);
    if (!destination) {
      return { ok: false, message: 'Destination is outside the allowed workspace.', error: 'restricted_path' };
    }
    if (fs.existsSync(destination) && fs.statSync(destination).isDirectory()) {
      destination = path.join(destination, path.basename(source));
    }
    if (destination === source) {
      return { ok: false, message: 'Source and destination are the same path.', error: 'same_path' };
    }
    const exists = fs.existsSync(destination);
    if (exists && !operation.overwrite) {
      return {
        ok: false,
        message: `Destination already exists: ${destination}. Overwrite requires explicit permission.`,
        resolvedPath: source,
        destinationPath: destination,
        error: 'destination_exists',
      };
    }
    const denied = await this.authorize(
      exists ? 'overwrite' : 'write',
      `${operation.type === 'move_path' ? 'Move' : 'Copy'} ${source} to ${destination}`,
      destination
    );
    if (denied) return denied;

    fs.mkdirSync(path.dirname(destination), { recursive: true });
    if (exists && operation.overwrite) {
      fs.rmSync(destination, { recursive: true, force: true });
    }
    if (operation.type === 'move_path') {
      fs.renameSync(source, destination);
    } else {
      fs.cpSync(source, destination, { recursive: operation.recursive !== false });
    }
    const verified =
      fs.existsSync(destination) &&
      (operation.type === 'copy_path' ? fs.existsSync(source) : !fs.existsSync(source));
    return {
      ok: verified,
      message: verified
        ? `${operation.type === 'move_path' ? 'Moved' : 'Copied'} ${path.basename(source)} to ${destination}.`
        : 'File transfer could not be verified.',
      resolvedPath: destination,
      destinationPath: destination,
      verified,
      error: verified ? undefined : 'verification_failed',
    };
  }

  private async deletePath(operation: UniversalFileOperation): Promise<UniversalFileResult> {
    const target = this.resolveExisting(operation.pathQuery || '', operation.parentDir);
    if (!target) {
      return { ok: false, message: `Could not find '${operation.pathQuery || ''}' to delete.`, error: 'path_not_found' };
    }
    if (target === this.homeDir || target === path.resolve('/')) {
      return { ok: false, message: 'Refused to delete a protected top-level directory.', error: 'protected_path' };
    }
    if (isProtectedDirectory(target, this.homeDir)) {
      return {
        ok: false,
        message: 'Refused to delete a protected top-level directory. Delete specific files inside it instead.',
        error: 'protected_path',
      };
    }
    const denied = await this.authorize('delete', `Permanently delete: ${target}`, target);
    if (denied) return denied;
    fs.rmSync(target, { recursive: true, force: false });
    const verified = !fs.existsSync(target);
    return {
      ok: verified,
      message: verified ? `Deleted ${path.basename(target)}.` : `Delete could not be verified for ${target}.`,
      resolvedPath: target,
      verified,
      error: verified ? undefined : 'verification_failed',
    };
  }

  private searchFiles(operation: UniversalFileOperation): UniversalFileResult {
    const root = operation.pathQuery
      ? this.resolveExisting(operation.pathQuery, operation.parentDir)
      : this.homeDir;
    if (!root) {
      return { ok: false, message: `Search root not found: '${operation.pathQuery || ''}'`, error: 'path_not_found' };
    }
    const query = (operation.query || '').trim().toLowerCase();
    if (!query) {
      return { ok: false, message: 'A search query is required.', error: 'missing_query' };
    }
    const maxDepth = Math.min(8, Math.max(1, operation.maxDepth ?? 4));
    const maxResults = Math.min(500, Math.max(1, operation.maxResults ?? 80));
    const matches: FileSearchMatch[] = [];
    const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
    while (queue.length > 0 && matches.length < maxResults) {
      const current = queue.shift()!;
      let items: fs.Dirent[] = [];
      try {
        items = fs.readdirSync(current.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const item of items) {
        if (matches.length >= maxResults) break;
        const fullPath = path.join(current.dir, item.name);
        const lowered = item.name.toLowerCase();
        if (lowered.includes(query)) {
          try {
            const stat = fs.statSync(fullPath);
            matches.push({
              path: fullPath,
              name: item.name,
              kind: item.isDirectory() ? 'folder' : 'file',
              size: stat.size,
              modifiedAt: stat.mtimeMs,
            });
          } catch {
            // Ignore entries that vanish during the scan.
          }
        }
        if (
          item.isDirectory() &&
          current.depth < maxDepth &&
          !SEARCH_SKIP_DIRS.has(item.name) &&
          !item.name.startsWith('.')
        ) {
          queue.push({ dir: fullPath, depth: current.depth + 1 });
        }
      }
    }
    return {
      ok: true,
      message: `Found ${matches.length} match(es) for '${query}' under ${root}.`,
      resolvedPath: root,
      matches,
      verified: true,
    };
  }

  private statPath(operation: UniversalFileOperation): UniversalFileResult {
    const resolved = this.resolveExisting(operation.pathQuery || '', operation.parentDir);
    if (!resolved) {
      return { ok: false, message: `Could not find '${operation.pathQuery || ''}'.`, error: 'path_not_found' };
    }
    const metadata = this.readMetadata(resolved);
    return {
      ok: true,
      message: `${metadata.kind === 'folder' ? 'Folder' : 'File'} ${metadata.name}, ${metadata.size} bytes.`,
      resolvedPath: resolved,
      targetKind: metadata.kind,
      metadata,
      verified: true,
    };
  }

  private readMetadata(target: string): FileMetadata {
    const stat = fs.statSync(target);
    const kind: 'file' | 'folder' = stat.isDirectory() ? 'folder' : 'file';
    const metadata: FileMetadata = {
      path: target,
      name: path.basename(target),
      kind,
      size: stat.size,
      modifiedAt: stat.mtimeMs,
      createdAt: stat.birthtimeMs,
      mode: stat.mode,
      extension: kind === 'file' ? path.extname(target) : '',
    };
    if (kind === 'folder') {
      try {
        metadata.itemCount = fs.readdirSync(target).length;
      } catch {
        metadata.itemCount = 0;
      }
    }
    return metadata;
  }

  private listDirectory(operation: UniversalFileOperation): UniversalFileResult {
    const resolved = this.resolveExisting(operation.pathQuery || '', operation.parentDir);
    if (!resolved) {
      return { ok: false, message: `Could not find '${operation.pathQuery || ''}'.`, error: 'path_not_found' };
    }
    if (!fs.statSync(resolved).isDirectory()) {
      return { ok: false, message: `${resolved} is not a directory.`, resolvedPath: resolved, error: 'not_a_directory' };
    }
    const entries = fs
      .readdirSync(resolved, { withFileTypes: true })
      .slice(0, 300)
      .map((item) => {
        let size = 0;
        let modifiedAt = 0;
        try {
          const stat = fs.statSync(path.join(resolved, item.name));
          size = stat.size;
          modifiedAt = stat.mtimeMs;
        } catch {
          // Ignore stale entries.
        }
        return {
          name: item.name,
          kind: (item.isDirectory() ? 'folder' : 'file') as 'file' | 'folder',
          size,
          modifiedAt,
        };
      });
    return {
      ok: true,
      message: `Listing ${entries.length} item(s) in ${path.basename(resolved)}.`,
      resolvedPath: resolved,
      targetKind: 'folder',
      entries,
      verified: true,
    };
  }

  private async openWithDefault(operation: UniversalFileOperation): Promise<UniversalFileResult> {
    const resolved = this.resolveExisting(operation.pathQuery || '', operation.parentDir);
    if (!resolved) {
      return { ok: false, message: `Could not find '${operation.pathQuery || ''}'.`, error: 'path_not_found' };
    }
    if (this.openWithDefaultFn) {
      const result = await this.openWithDefaultFn(resolved);
      return {
        ok: result.ok,
        message: result.message,
        resolvedPath: resolved,
        verified: result.ok,
        error: result.ok ? undefined : 'open_failed',
      };
    }
    const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer.exe' : 'xdg-open';
    const result = await this.runCommand(command, [resolved], { timeoutMs: 10_000 });
    return {
      ok: result.ok,
      message: result.ok
        ? `Opened ${path.basename(resolved)} with its default application.`
        : `Could not open ${resolved}: ${result.error || result.stderr}`,
      resolvedPath: resolved,
      verified: result.ok,
      error: result.ok ? undefined : 'open_failed',
    };
  }

  private async openInFileManager(operation: UniversalFileOperation): Promise<UniversalFileResult> {
    const resolved = this.resolveExisting(operation.pathQuery || '', operation.parentDir);
    if (!resolved) {
      return { ok: false, message: `Could not find '${operation.pathQuery || ''}'.`, error: 'path_not_found' };
    }
    const directory = fs.statSync(resolved).isDirectory() ? resolved : path.dirname(resolved);
    if (this.openInFileManagerFn) {
      const result = await this.openInFileManagerFn(directory);
      return {
        ok: result.ok,
        message: result.message,
        resolvedPath: directory,
        verified: result.ok,
        error: result.ok ? undefined : 'open_failed',
      };
    }
    const result = await this.runCommand('xdg-open', [directory], { timeoutMs: 10_000 });
    return {
      ok: result.ok,
      message: result.ok
        ? `Opened ${directory} in the default file manager.`
        : `Could not open ${directory}: ${result.error || result.stderr}`,
      resolvedPath: directory,
      verified: result.ok,
      error: result.ok ? undefined : 'open_failed',
    };
  }

  private async extractText(operation: UniversalFileOperation): Promise<UniversalFileResult> {
    const resolved = this.resolveExisting(operation.pathQuery || '', operation.parentDir);
    if (!resolved) {
      return { ok: false, message: `Could not find '${operation.pathQuery || ''}'.`, error: 'path_not_found' };
    }
    if (!fs.statSync(resolved).isFile()) {
      return { ok: false, message: 'Text extraction requires a file.', resolvedPath: resolved, error: 'not_a_file' };
    }
    const extension = path.extname(resolved).toLowerCase();
    if (extension === '.pdf') {
      const result = await this.runCommand('pdftotext', ['-layout', resolved, '-'], { timeoutMs: 30_000 });
      if (!result.ok) {
        return {
          ok: false,
          message: `Could not extract text from PDF: ${result.error || result.stderr || 'pdftotext unavailable'}.`,
          resolvedPath: resolved,
          error: 'pdf_extraction_failed',
        };
      }
      return {
        ok: true,
        message: `Extracted ${result.stdout.length} characters from ${path.basename(resolved)}.`,
        resolvedPath: resolved,
        targetKind: 'file',
        content: result.stdout.slice(0, 400_000),
        verified: true,
      };
    }
    if (['.txt', '.md', '.markdown', '.json', '.csv', '.tsv', '.log', '.html', '.htm', '.xml', '.yaml', '.yml', '.ini', '.toml', '.py', '.js', '.ts', '.tsx', '.jsx', '.c', '.cpp', '.h', '.sh', '.css', '.sql', '.rst'].includes(extension)) {
      return this.readPath({ ...operation, pathQuery: resolved });
    }
    return {
      ok: false,
      message: `Text extraction for '${extension || 'unknown'}' files is not supported by the built-in engine. Open the document with a dedicated adapter instead.`,
      resolvedPath: resolved,
      error: 'unsupported_document_type',
    };
  }

  public snapshot(operation: UniversalFileOperation): UniversalFileResult {
    const root = this.resolveExisting(operation.pathQuery || '', operation.parentDir);
    if (!root) {
      return { ok: false, message: `Could not find '${operation.pathQuery || ''}'.`, error: 'path_not_found' };
    }
    const entries: FileChangeSnapshot['entries'] = {};
    const maxDepth = Math.min(8, Math.max(0, operation.maxDepth ?? 4));
    const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
    while (queue.length > 0) {
      const current = queue.shift()!;
      let items: fs.Dirent[] = [];
      try {
        items = fs.readdirSync(current.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const item of items) {
        if (item.name.startsWith('.') || SEARCH_SKIP_DIRS.has(item.name)) continue;
        const fullPath = path.join(current.dir, item.name);
        try {
          const stat = fs.statSync(fullPath);
          entries[fullPath] = {
            size: stat.size,
            modifiedAt: stat.mtimeMs,
            kind: item.isDirectory() ? 'folder' : 'file',
          };
        } catch {
          continue;
        }
        if (item.isDirectory() && current.depth < maxDepth) {
          queue.push({ dir: fullPath, depth: current.depth + 1 });
        }
      }
    }
    return {
      ok: true,
      message: `Captured ${Object.keys(entries).length} entry/entries under ${root}.`,
      resolvedPath: root,
      snapshot: { root, capturedAt: Date.now(), entries },
      verified: true,
    };
  }

  public diffSnapshots(before: FileChangeSnapshot, after: FileChangeSnapshot): FileChangeDiff {
    const added: string[] = [];
    const modified: string[] = [];
    const removed: string[] = [];
    for (const [entryPath, entry] of Object.entries(after.entries)) {
      const previous = before.entries[entryPath];
      if (!previous) added.push(entryPath);
      else if (previous.size !== entry.size || previous.modifiedAt !== entry.modifiedAt) {
        modified.push(entryPath);
      }
    }
    for (const entryPath of Object.keys(before.entries)) {
      if (!after.entries[entryPath]) removed.push(entryPath);
    }
    return { added, modified, removed };
  }
}

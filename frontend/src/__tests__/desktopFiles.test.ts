import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, vi } from 'vitest';
import { DesktopFileManager } from '../../desktop/desktopFiles';

describe('DesktopFileManager (open, create, write, read, permissioned delete)', () => {
  it('can consume delete approval without deleting so a confirmed terminal action can run it', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sde-pavan-delete-approval-'));
    try {
      const target = path.join(tmpHome, 'delete-me.txt');
      fs.writeFileSync(target, 'keep until execution', 'utf8');
      const fm = new DesktopFileManager({ homeDir: tmpHome });
      const pending = fm.prepareDelete(target);
      expect(pending.ok).toBe(true);

      const approval = fm.takeDeleteApproval(pending.deleteToken!);
      expect(approval).toEqual({ ok: true, resolvedPath: target, targetKind: 'file' });
      expect(fs.existsSync(target)).toBe(true);
      expect(fm.takeDeleteApproval(pending.deleteToken!).ok).toBe(false);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('resolves folders case-insensitively, creates/writes/appends/reads files, and enforces delete confirmation token', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sde-pavan-files-'));
    try {
      const desktopDir = path.join(tmpHome, 'Desktop');
      const othersDir = path.join(tmpHome, 'others', 'SDE_internship');
      const sdkDir = path.join(othersDir, 'SDK-9');
      fs.mkdirSync(desktopDir, { recursive: true });
      fs.mkdirSync(sdkDir, { recursive: true });

      const spawnFn = vi.fn().mockReturnValue(null);
      const fm = new DesktopFileManager({
        homeDir: tmpHome,
        allowedRoots: [tmpHome],
        platform: 'linux',
        spawnFn,
      });

      // 1. Open "sdk-9 folder" resolves SDK-9 cleanly
      const openRes = await fm.openPath('sdk-9 folder');
      expect(openRes.ok).toBe(true);
      expect(openRes.targetKind).toBe('folder');
      expect(openRes.resolvedPath).toBe(sdkDir);
      expect(spawnFn).toHaveBeenCalledWith('xdg-open', [sdkDir], { detached: true, stdio: 'ignore' });

      // 2. Create folder & file, write + append + read
      const mkDirRes = fm.createPath({ targetType: 'folder', pathQuery: 'work_notes', parentDir: 'Desktop' });
      expect(mkDirRes.ok).toBe(true);
      expect(fs.existsSync(path.join(desktopDir, 'work_notes'))).toBe(true);

      const mkFileRes = fm.createPath({
        targetType: 'file',
        pathQuery: 'todo.txt',
        parentDir: path.join(desktopDir, 'work_notes'),
        content: 'line 1',
      });
      expect(mkFileRes.ok).toBe(true);

      const appendRes = fm.writeFile({
        pathQuery: path.join(desktopDir, 'work_notes', 'todo.txt'),
        content: 'line 2',
        append: true,
      });
      expect(appendRes.ok).toBe(true);

      const readRes = fm.readPath(path.join(desktopDir, 'work_notes', 'todo.txt'));
      expect(readRes.ok).toBe(true);
      expect(readRes.content).toBe('line 1\nline 2');

      // 3. Protected folders and paths outside home must NEVER be deleted
      const prot = fm.prepareDelete('Desktop');
      expect(prot.ok).toBe(false);
      expect(prot.error).toBe('protected_path');

      const outside = fm.writeFile({ pathQuery: '/etc/shadow', content: 'hack' });
      expect(outside.ok).toBe(false);
      expect(outside.error).toBe('restricted_path');

      // 4. Delete MUST wait for explicit confirmation token before removing anything
      const todoFile = path.join(desktopDir, 'work_notes', 'todo.txt');
      const prep = fm.prepareDelete(todoFile);
      expect(prep.ok).toBe(true);
      expect(prep.requiresPermission).toBe(true);
      expect(prep.deleteToken).toBeTruthy();
      expect(fs.existsSync(todoFile)).toBe(true);

      // Bad token cannot delete
      const badConfirm = fm.confirmDelete('wrong-token');
      expect(badConfirm.ok).toBe(false);
      expect(fs.existsSync(todoFile)).toBe(true);

      // Valid confirmation deletes cleanly and invalidates token afterwards
      const goodConfirm = fm.confirmDelete(prep.deleteToken!);
      expect(goodConfirm.ok).toBe(true);
      expect(fs.existsSync(todoFile)).toBe(false);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

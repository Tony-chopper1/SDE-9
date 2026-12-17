import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { buildTerminalFileCommand } from '../../desktop/terminalFileOperations';

describe('buildTerminalFileCommand', () => {
  it('passes file content as base64 and quotes paths safely', () => {
    const command = buildTerminalFileCommand({
      type: 'write_file',
      targetPath: "/home/user/notes' draft.txt",
      content: 'hello\n"; rm -rf ~',
    });

    expect(command).toContain("'\\''");
    expect(command).toContain(Buffer.from('hello\n"; rm -rf ~', 'utf8').toString('base64'));
    expect(command).not.toContain('hello\n"; rm -rf ~');
    expect(command).toContain('> ');
  });

  it('requires an approved target kind for delete commands', () => {
    expect(() =>
      buildTerminalFileCommand({
        type: 'delete_path',
        targetPath: '/home/user/notes.txt',
      })
    ).toThrow('confirmed file or folder target');

    expect(
      buildTerminalFileCommand({
        type: 'delete_path',
        targetPath: '/home/user/notes',
        targetKind: 'folder',
      })
    ).toContain('command rm -r --');
  });

  it('rejects relative and multiline target paths', () => {
    expect(() =>
      buildTerminalFileCommand({ type: 'create_file', targetPath: '../notes.txt' })
    ).toThrow('valid absolute path');
    expect(() =>
      buildTerminalFileCommand({ type: 'create_file', targetPath: '/home/user/a\nb' })
    ).toThrow('valid absolute path');
  });

  it('creates, edits, appends, and removes only the requested temporary targets', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-file-action-'));
    try {
      const filePath = path.join(root, "notes' draft.txt");
      const run = (action: Parameters<typeof buildTerminalFileCommand>[0]) => {
        const output = execFileSync(
          'bash',
          ['--noprofile', '--norc', '-c', buildTerminalFileCommand(action)],
          { encoding: 'utf8' }
        );
        expect(output).toContain('[Agent] File operation succeeded.');
      };

      run({
        type: 'create_file',
        targetPath: filePath,
        content: 'first line\n',
      });
      expect(fs.readFileSync(filePath, 'utf8')).toBe('first line\n');

      run({
        type: 'write_file',
        targetPath: filePath,
        content: 'second line',
        append: true,
      });
      expect(fs.readFileSync(filePath, 'utf8')).toBe('first line\nsecond line');

      run({ type: 'delete_path', targetPath: filePath, targetKind: 'file' });
      expect(fs.existsSync(filePath)).toBe(false);

      const folderPath = path.join(root, 'generated-folder');
      run({ type: 'create_folder', targetPath: folderPath });
      expect(fs.statSync(folderPath).isDirectory()).toBe(true);
      run({ type: 'delete_path', targetPath: folderPath, targetKind: 'folder' });
      expect(fs.existsSync(folderPath)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

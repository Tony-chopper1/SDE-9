import * as path from 'path';

export type TerminalFileActionType = 'create_file' | 'create_folder' | 'write_file' | 'delete_path';

export interface TerminalFileAction {
  type: TerminalFileActionType;
  targetPath: string;
  content?: string;
  append?: boolean;
  targetKind?: 'file' | 'folder';
}

function quoteShellArgument(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildTerminalFileCommand(action: TerminalFileAction): string {
  const { type, targetPath } = action;
  if (!path.isAbsolute(targetPath) || /[\0\r\n]/.test(targetPath)) {
    throw new Error('Terminal file actions require a valid absolute path.');
  }

  const target = quoteShellArgument(targetPath);
  const parent = quoteShellArgument(path.dirname(targetPath));
  const label =
    type === 'create_folder'
      ? 'Creating folder'
      : type === 'create_file'
        ? 'Creating file'
        : type === 'write_file'
          ? action.append
            ? 'Appending to file'
            : 'Updating file'
          : `Deleting ${action.targetKind}`;
  let operation: string;

  switch (type) {
    case 'create_folder':
      operation = `command mkdir -p -- ${target}`;
      break;
    case 'create_file': {
      const content = action.content || '';
      operation = content
        ? `command mkdir -p -- ${parent} && printf '%s' '${Buffer.from(content, 'utf8').toString('base64')}' | command base64 -d > ${target}`
        : `command mkdir -p -- ${parent} && command touch -- ${target}`;
      break;
    }
    case 'write_file': {
      const content = action.content || '';
      const redirect = action.append ? '>>' : '>';
      operation = `command mkdir -p -- ${parent} && printf '%s' '${Buffer.from(content, 'utf8').toString('base64')}' | command base64 -d ${redirect} ${target}`;
      break;
    }
    case 'delete_path':
      if (action.targetKind === 'folder') {
        operation = `command rm -r -- ${target}`;
      } else if (action.targetKind === 'file') {
        operation = `command rm -- ${target}`;
      } else {
        throw new Error('Terminal delete actions require a confirmed file or folder target.');
      }
      break;
  }

  return `printf '[Agent] ${label}: %s\\n' ${target}; (set -o pipefail; ${operation}); __agent_status=$?; if [ "$__agent_status" -eq 0 ]; then printf '\\n[Agent] File operation succeeded.\\n'; else printf '\\n[Agent] File operation failed (exit %s).\\n' "$__agent_status"; fi`;
}

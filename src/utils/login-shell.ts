import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';

/**
 * What the person's own terminal would find. The Mac app and a pm2 daemon start
 * without the PATH a terminal has, so both ask the login shell for it and look
 * for programs here, and always agree on what is installed.
 */

const TIMEOUT_MS = 5_000;
const MARKER = '__AGENTUSE_LOGIN_PATH__';

/** The PATH of the person's login shell, or `fallback` when the shell does not answer. */
export function loginShellPath(shell = process.env.SHELL, fallback = process.env.PATH ?? ''): Promise<string> {
  const program = shell && path.isAbsolute(shell) ? shell : '/bin/zsh';
  return new Promise((resolve) => {
    execFile(
      program,
      ['-ilc', `printf '\\n${MARKER}%s\\n' "$PATH"`],
      { timeout: TIMEOUT_MS, maxBuffer: 1_000_000, env: { ...process.env, TERM: 'dumb' } },
      (_error, stdout) => {
        // A shell that complains about its rc files still prints the marker.
        const at = stdout.lastIndexOf(MARKER);
        resolve((at === -1 ? '' : stdout.slice(at + MARKER.length).split('\n')[0]) || fallback);
      },
    );
  });
}

function isProgram(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The full path of the first program of this name on the PATH. A shell alias of the same name does not hide it. */
export function findProgram(pathValue: string, name: string, exists: (file: string) => boolean = isProgram): string | undefined {
  return pathValue.split(path.delimiter)
    .filter((directory) => path.isAbsolute(directory))
    .map((directory) => path.join(directory, name))
    .find(exists);
}

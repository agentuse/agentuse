import { execFile } from 'node:child_process';
import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CodingAgentId } from './coding-agents';

/**
 * The coding agent programs (CLIs) on this computer, and opening one in
 * Terminal with a prompt. The dashboard's escape hatch uses this when the
 * reviser finds a fix that belongs outside the agent's own files.
 *
 * Detection asks the person's login shell, not this process's PATH: the Mac
 * app and a pm2 daemon start without the PATH a terminal has, so a CLI that
 * Terminal finds would look missing here.
 */

const CLI_BINARIES: Record<CodingAgentId, { bin: string; name: string }> = {
  'claude-code': { bin: 'claude', name: 'Claude Code' },
  codex: { bin: 'codex', name: 'Codex' },
};

const DETECT_TIMEOUT_MS = 5_000;
const DETECT_CACHE_MS = 60_000;
const MARKER = '__agentuse_cli__';

export interface CodingAgentCli {
  id: CodingAgentId;
  name: string;
  /** Absolute path the login shell resolved, so Terminal runs the same program. */
  path: string;
}

/** The shell script that prints one marker line per CLI the shell can find. */
export function cliDetectScript(): string {
  return Object.entries(CLI_BINARIES)
    .map(([id, { bin }]) => `printf '${MARKER}%s=%s\\n' '${id}' "$(command -v ${bin} 2>/dev/null)"`)
    .join('; ');
}

/** Reads the marker lines back. Shell start-up noise and aliases are ignored: only absolute paths count. */
export function parseCliDetectOutput(output: string): CodingAgentCli[] {
  const found: CodingAgentCli[] = [];
  for (const line of output.split('\n')) {
    const at = line.indexOf(MARKER);
    if (at === -1) continue;
    const [id, resolved] = line.slice(at + MARKER.length).split('=', 2) as [string, string | undefined];
    const cli = CLI_BINARIES[id as CodingAgentId];
    const target = resolved?.trim();
    if (!cli || !target || !path.isAbsolute(target)) continue;
    found.push({ id: id as CodingAgentId, name: cli.name, path: target });
  }
  return found;
}

let cached: { at: number; clis: CodingAgentCli[] } | undefined;

export async function detectCodingAgentClis(now = Date.now()): Promise<CodingAgentCli[]> {
  if (cached && now - cached.at < DETECT_CACHE_MS) return cached.clis;
  const shell = process.env.SHELL && path.isAbsolute(process.env.SHELL) ? process.env.SHELL : '/bin/zsh';
  const output = await new Promise<string>((resolve) => {
    execFile(shell, ['-ilc', cliDetectScript()], { timeout: DETECT_TIMEOUT_MS, env: { ...process.env, TERM: 'dumb' } }, (_error, stdout) => {
      // A shell that complains about its rc files still prints the markers.
      resolve(typeof stdout === 'string' ? stdout : '');
    });
  });
  const clis = parseCliDetectOutput(output);
  cached = { at: now, clis };
  return clis;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The .command file Terminal runs. The prompt travels in its own file and is
 * read with $(cat), whose output the shell does not parse again, so nothing in
 * the prompt can run as a command.
 */
export function terminalLaunchScript(input: { cliPath: string; cwd: string; promptFile: string }): string {
  return [
    '#!/bin/sh',
    `cd ${shellQuote(input.cwd)} || exit 1`,
    `prompt="$(cat ${shellQuote(input.promptFile)})"`,
    `rm -f ${shellQuote(input.promptFile)}`,
    `exec ${shellQuote(input.cliPath)} "$prompt"`,
    '',
  ].join('\n');
}

/** Opens a new Terminal window running the CLI with the prompt. macOS only. */
export async function launchCodingAgentInTerminal(cli: CodingAgentCli, cwd: string, prompt: string): Promise<void> {
  if (process.platform !== 'darwin') throw new Error('Opening a coding agent is only available on macOS');
  const dir = await mkdtemp(path.join(tmpdir(), 'agentuse-handoff-'));
  const promptFile = path.join(dir, 'prompt.txt');
  const scriptFile = path.join(dir, 'open.command');
  await writeFile(promptFile, prompt, { mode: 0o600 });
  await writeFile(scriptFile, terminalLaunchScript({ cliPath: cli.path, cwd, promptFile }), { mode: 0o700 });
  await chmod(scriptFile, 0o700);
  await new Promise<void>((resolve, reject) => {
    execFile('/usr/bin/open', ['-a', 'Terminal', scriptFile], { timeout: DETECT_TIMEOUT_MS }, (error) => error ? reject(error) : resolve());
  });
}

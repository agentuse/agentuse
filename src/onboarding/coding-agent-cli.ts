import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

/**
 * The coding agent programs (CLIs) on this computer, and opening one in
 * Terminal with a prompt. The dashboard's escape hatch uses this when the
 * reviser finds a fix that belongs outside the agent's own files.
 *
 * Detection asks the person's login shell, not this process's PATH: the Mac
 * app and a pm2 daemon start without the PATH a terminal has, so a CLI that
 * Terminal finds would look missing here.
 */

/** Coding agent programs AgentUse can open: for a hand-off, and in the Mac app's chat beside a run. */
export const CODING_AGENT_CLI_IDS = ['claude-code', 'codex', 'pi'] as const;
export type CodingAgentCliId = typeof CODING_AGENT_CLI_IDS[number];

export function isCodingAgentCliId(value: unknown): value is CodingAgentCliId {
  return typeof value === 'string' && (CODING_AGENT_CLI_IDS as readonly string[]).includes(value);
}

const CLI_BINARIES: Record<CodingAgentCliId, { bin: string; name: string }> = {
  'claude-code': { bin: 'claude', name: 'Claude Code' },
  codex: { bin: 'codex', name: 'Codex' },
  pi: { bin: 'pi', name: 'Pi' },
};

const DETECT_TIMEOUT_MS = 5_000;
const DETECT_CACHE_MS = 60_000;
const MARKER = '__agentuse_cli__';

export interface CodingAgentCli {
  id: CodingAgentCliId;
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
    const cli = CLI_BINARIES[id as CodingAgentCliId];
    const target = resolved?.trim();
    if (!cli || !target || !path.isAbsolute(target)) continue;
    found.push({ id: id as CodingAgentCliId, name: cli.name, path: target });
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
 * Terminal apps a hand-off can open in. Terminal and iTerm run a .command file
 * they are asked to open (iTerm asks once first); Ghostty takes the script as
 * the command of a new window. Warp has no way to be handed a command, so it
 * is not offered.
 */
export const TERMINAL_APPS = {
  terminal: { name: 'Terminal', bundle: 'Terminal.app', opens: 'file' },
  iterm: { name: 'iTerm', bundle: 'iTerm.app', opens: 'file' },
  ghostty: { name: 'Ghostty', bundle: 'Ghostty.app', opens: 'command' },
} as const;

export type TerminalAppId = keyof typeof TERMINAL_APPS;
export const DEFAULT_TERMINAL_APP: TerminalAppId = 'terminal';

export function isTerminalAppId(value: unknown): value is TerminalAppId {
  return typeof value === 'string' && Object.hasOwn(TERMINAL_APPS, value);
}

const APP_FOLDERS = ['/Applications', '/System/Applications/Utilities', path.join(homedir(), 'Applications')];

/** The terminal apps installed on this Mac, in the order they are offered. */
export function installedTerminalApps(folders: string[] = APP_FOLDERS): { id: TerminalAppId; name: string }[] {
  return (Object.entries(TERMINAL_APPS) as [TerminalAppId, (typeof TERMINAL_APPS)[TerminalAppId]][])
    .filter(([, app]) => folders.some((folder) => existsSync(path.join(folder, app.bundle))))
    .map(([id, app]) => ({ id, name: app.name }));
}

/** The arguments to /usr/bin/open that run the script in a new window of that terminal. */
export function terminalOpenArgs(terminal: TerminalAppId, scriptFile: string): string[] {
  const app = TERMINAL_APPS[terminal];
  const appName = app.bundle.replace(/\.app$/, '');
  // -n: a running Ghostty ignores --args, so the command needs its own instance.
  return app.opens === 'file' ? ['-a', appName, scriptFile] : ['-na', appName, '--args', '-e', '/bin/sh', scriptFile];
}

/**
 * The .command file the terminal runs. The prompt travels in its own file and is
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

/** Opens a new window of the terminal app running the CLI with the prompt. macOS only. */
export async function launchCodingAgentInTerminal(cli: CodingAgentCli, cwd: string, prompt: string, terminal: TerminalAppId = DEFAULT_TERMINAL_APP): Promise<void> {
  if (process.platform !== 'darwin') throw new Error('Opening a coding agent is only available on macOS');
  const dir = await mkdtemp(path.join(tmpdir(), 'agentuse-handoff-'));
  const promptFile = path.join(dir, 'prompt.txt');
  const scriptFile = path.join(dir, 'open.command');
  await writeFile(promptFile, prompt, { mode: 0o600 });
  await writeFile(scriptFile, terminalLaunchScript({ cliPath: cli.path, cwd, promptFile }), { mode: 0o700 });
  await chmod(scriptFile, 0o700);
  await new Promise<void>((resolve, reject) => {
    execFile('/usr/bin/open', terminalOpenArgs(terminal, scriptFile), { timeout: DETECT_TIMEOUT_MS }, (error) => error ? reject(error) : resolve());
  });
}

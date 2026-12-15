import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { findProgram, loginShellPath } from '../utils/login-shell';

/**
 * The coding agent programs (CLIs) on this computer, and opening one in
 * Terminal with a prompt. The dashboard's escape hatch uses this when the
 * reviser finds a fix that belongs outside the agent's own files.
 *
 * The Mac app's chat beside a run uses the same lookup, so the two never
 * disagree about which coding agents are installed.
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

const OPEN_TIMEOUT_MS = 5_000;
const DETECT_CACHE_MS = 60_000;

export interface CodingAgentCli {
  id: CodingAgentCliId;
  name: string;
  /** Absolute path from the login shell's PATH, so Terminal runs the same program. */
  path: string;
}

/** The coding agent programs on this PATH, in the order they are offered. */
export function findCodingAgentClis(pathValue: string, exists?: (file: string) => boolean): CodingAgentCli[] {
  return CODING_AGENT_CLI_IDS.flatMap((id) => {
    const { bin, name } = CLI_BINARIES[id];
    const found = findProgram(pathValue, bin, exists);
    return found ? [{ id, name, path: found }] : [];
  });
}

let cached: { at: number; clis: CodingAgentCli[] } | undefined;

export async function detectCodingAgentClis(now = Date.now()): Promise<CodingAgentCli[]> {
  if (cached && now - cached.at < DETECT_CACHE_MS) return cached.clis;
  const clis = findCodingAgentClis(await loginShellPath());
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
 * the prompt can run as a command. PATH is set because Ghostty runs the script
 * without the person's shell start-up files.
 */
export function terminalLaunchScript(input: { cliPath: string; cwd: string; promptFile: string; pathValue: string }): string {
  return [
    '#!/bin/sh',
    `export PATH=${shellQuote(input.pathValue)}`,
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
  await writeFile(scriptFile, terminalLaunchScript({ cliPath: cli.path, cwd, promptFile, pathValue: await loginShellPath() }), { mode: 0o700 });
  await chmod(scriptFile, 0o700);
  await new Promise<void>((resolve, reject) => {
    execFile('/usr/bin/open', terminalOpenArgs(terminal, scriptFile), { timeout: OPEN_TIMEOUT_MS }, (error) => error ? reject(error) : resolve());
  });
}

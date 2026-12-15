import { describe, expect, it } from 'bun:test';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { findProgram, loginShellPath } from '../src/utils/login-shell';
import { findCodingAgentClis, installedTerminalApps, isTerminalAppId, terminalLaunchScript, terminalOpenArgs } from '../src/onboarding/coding-agent-cli';

describe('coding agent CLI detection', () => {
  it('finds each CLI on the PATH, in the order they are offered, and only by absolute path', () => {
    const files = ['/Users/me/.nvm/bin/pi', '/Users/me/.local/bin/claude', 'bin/codex'];
    expect(findCodingAgentClis('bin:/Users/me/.nvm/bin:/Users/me/.local/bin', (file) => files.includes(file))).toEqual([
      { id: 'claude-code', name: 'Claude Code', path: '/Users/me/.local/bin/claude' },
      { id: 'pi', name: 'Pi', path: '/Users/me/.nvm/bin/pi' },
    ]);
    expect(findCodingAgentClis('', () => true)).toEqual([]);
  });

  it('skips folders and files that cannot run', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'agentuse-find-'));
    try {
      await mkdir(path.join(dir, 'a', 'tool'), { recursive: true });
      await mkdir(path.join(dir, 'b'));
      await writeFile(path.join(dir, 'b', 'tool'), 'notes');
      expect(findProgram(`${dir}/a:${dir}/b`, 'tool')).toBeUndefined();
      await chmod(path.join(dir, 'b', 'tool'), 0o755);
      expect(findProgram(`${dir}/a:${dir}/b`, 'tool')).toBe(path.join(dir, 'b', 'tool'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reads the PATH from a login shell that also prints noise, and falls back when the shell fails', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'agentuse-shell-'));
    try {
      const shell = path.join(dir, 'noisy-shell');
      await writeFile(shell, '#!/bin/sh\necho "Welcome back!"\nPATH=/from/login:/bin\neval "$2"\necho bye\nexit 1\n');
      await chmod(shell, 0o755);
      expect(await loginShellPath(shell, '/fallback')).toBe('/from/login:/bin');
      expect(await loginShellPath(path.join(dir, 'missing'), '/fallback')).toBe('/fallback');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('terminal launch script', () => {
  it('hands the prompt over as one argument without running anything inside it', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'agentuse-launch-test-'));
    try {
      const marker = path.join(dir, 'pwned');
      const received = path.join(dir, 'received.txt');
      const cli = path.join(dir, "fake cli's");
      await writeFile(cli, `#!/bin/sh\nprintf '%s' "$1" > '${received}'\nprintf '%s' "$#" >> '${received}.argc'\n`);
      await chmod(cli, 0o755);
      const prompt = `Fix it. $(touch ${marker}) \`touch ${marker}\` "quoted" 'single' $HOME\nsecond line`;
      const promptFile = path.join(dir, 'prompt.txt');
      await writeFile(promptFile, prompt);
      const script = terminalLaunchScript({ cliPath: cli, cwd: dir, promptFile, pathValue: '/usr/bin:/bin' });
      const run = spawnSync('/bin/sh', ['-c', script], { encoding: 'utf8' });
      expect(run.status).toBe(0);
      expect(await readFile(received, 'utf8')).toBe(prompt);
      expect(await readFile(`${received}.argc`, 'utf8')).toBe('1');
      expect(await Bun.file(marker).exists()).toBe(false);
      expect(await Bun.file(promptFile).exists()).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('finds the programs the CLI needs in a terminal that skips the shell start-up files', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'agentuse-launch-test-'));
    try {
      const bin = path.join(dir, 'bin');
      await mkdir(bin);
      await writeFile(path.join(bin, 'agentuse-test-runtime'), '#!/bin/sh\necho started\n', { mode: 0o755 });
      const cli = path.join(dir, 'cli');
      await writeFile(cli, '#!/bin/sh\nexec agentuse-test-runtime\n', { mode: 0o755 });
      const promptFile = path.join(dir, 'prompt.txt');
      await writeFile(promptFile, 'Fix it');
      const script = terminalLaunchScript({ cliPath: cli, cwd: dir, promptFile, pathValue: `${bin}:/usr/bin:/bin` });
      const run = spawnSync('/bin/sh', ['-c', script], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
      expect(run.stdout).toBe('started\n');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('terminal apps for a hand-off', () => {
  it('offers only the terminal apps installed, in a fixed order', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'agentuse-terminals-'));
    try {
      const apps = path.join(root, 'Applications');
      await mkdir(path.join(apps, 'Ghostty.app'), { recursive: true });
      await mkdir(path.join(apps, 'Warp.app'), { recursive: true });
      const utilities = path.join(root, 'Utilities');
      await mkdir(path.join(utilities, 'Terminal.app'), { recursive: true });
      expect(installedTerminalApps([apps, utilities])).toEqual([
        { id: 'terminal', name: 'Terminal' },
        { id: 'ghostty', name: 'Ghostty' },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('opens the script as a file in Terminal and iTerm, and as the window command in Ghostty', () => {
    expect(terminalOpenArgs('terminal', '/t/open.command')).toEqual(['-a', 'Terminal', '/t/open.command']);
    expect(terminalOpenArgs('iterm', '/t/open.command')).toEqual(['-a', 'iTerm', '/t/open.command']);
    // A running Ghostty drops --args, so the command gets a new instance.
    expect(terminalOpenArgs('ghostty', '/t/open.command')).toEqual(['-na', 'Ghostty', '--args', '-e', '/bin/sh', '/t/open.command']);
  });

  it('accepts only known terminal ids', () => {
    expect(isTerminalAppId('ghostty')).toBe(true);
    expect(isTerminalAppId('warp')).toBe(false);
    expect(isTerminalAppId('toString')).toBe(false);
  });
});

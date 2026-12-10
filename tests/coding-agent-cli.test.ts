import { describe, expect, it } from 'bun:test';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { cliDetectScript, installedTerminalApps, isTerminalAppId, parseCliDetectOutput, terminalLaunchScript, terminalOpenArgs } from '../src/onboarding/coding-agent-cli';

describe('coding agent CLI detection', () => {
  it('asks the shell for every CLI', () => {
    const script = cliDetectScript();
    expect(script).toContain('command -v claude');
    expect(script).toContain('command -v codex');
    expect(script).toContain('command -v pi');
  });

  it('keeps only absolute paths from the marker lines, ignoring shell noise', () => {
    const output = [
      'zsh: no such option: zle',
      '__agentuse_cli__claude-code=/Users/me/.local/bin/claude',
      '__agentuse_cli__codex=',
      '__agentuse_cli__pi=/Users/me/.nvm/bin/pi',
      'Welcome back!',
    ].join('\n');
    expect(parseCliDetectOutput(output)).toEqual([
      { id: 'claude-code', name: 'Claude Code', path: '/Users/me/.local/bin/claude' },
      { id: 'pi', name: 'Pi', path: '/Users/me/.nvm/bin/pi' },
    ]);
  });

  it('ignores aliases and unknown ids', () => {
    const output = '__agentuse_cli__codex=alias codex=foo\n__agentuse_cli__cursor=/usr/bin/cursor';
    expect(parseCliDetectOutput(output)).toEqual([]);
  });

  it('finds a CLI through a real shell', () => {
    const result = spawnSync('/bin/sh', ['-c', cliDetectScript()], { env: { PATH: '/bin:/usr/bin' }, encoding: 'utf8' });
    // Neither CLI is on this PATH, so both markers come back empty.
    expect(parseCliDetectOutput(result.stdout)).toEqual([]);
    expect(result.stdout).toContain('__agentuse_cli__claude-code=');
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
      const script = terminalLaunchScript({ cliPath: cli, cwd: dir, promptFile });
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

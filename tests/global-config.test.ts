import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  loadGlobalConfig,
  getGlobalConfigDir,
  getGlobalConfigPath,
  getGlobalEnvPath,
  getManagedProjectsRoot,
  loadGlobalEnv,
  applyGlobalConfigEnv,
  expandHome,
  loadModelSettings,
  resetModelSettingsCache,
  persistCodingAgentsConfig,
} from '../src/utils/global-config';

function makeTmpConfig(content: string | object): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentuse-cfg-'));
  const file = path.join(dir, 'config.json');
  const body = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
  fs.writeFileSync(file, body);
  return file;
}

describe('getGlobalConfigPath', () => {
  const originalConfigDir = process.env.AGENTUSE_CONFIG_DIR;
  const originalConfig = process.env.AGENTUSE_CONFIG;
  const originalEnv = process.env.AGENTUSE_ENV;
  beforeEach(() => {
    delete process.env.AGENTUSE_CONFIG_DIR;
    delete process.env.AGENTUSE_CONFIG;
    delete process.env.AGENTUSE_ENV;
  });
  afterEach(() => {
    if (originalConfigDir === undefined) delete process.env.AGENTUSE_CONFIG_DIR;
    else process.env.AGENTUSE_CONFIG_DIR = originalConfigDir;
    if (originalConfig === undefined) delete process.env.AGENTUSE_CONFIG;
    else process.env.AGENTUSE_CONFIG = originalConfig;
    if (originalEnv === undefined) delete process.env.AGENTUSE_ENV;
    else process.env.AGENTUSE_ENV = originalEnv;
  });

  it('returns ~/.agentuse/config.json by default', () => {
    expect(getGlobalConfigPath()).toBe(path.join(os.homedir(), '.agentuse', 'config.json'));
  });

  it('derives config, env, and managed projects from AGENTUSE_CONFIG_DIR', () => {
    process.env.AGENTUSE_CONFIG_DIR = '/tmp/agentuse-profile';
    expect(getGlobalConfigDir()).toBe('/tmp/agentuse-profile');
    expect(getGlobalConfigPath()).toBe('/tmp/agentuse-profile/config.json');
    expect(getGlobalEnvPath()).toBe('/tmp/agentuse-profile/.env');
    expect(getManagedProjectsRoot()).toBe('/tmp/agentuse-profile/projects');
  });

  it('resolves relative AGENTUSE_CONFIG_DIR to absolute', () => {
    process.env.AGENTUSE_CONFIG_DIR = './relative-profile';
    expect(path.isAbsolute(getGlobalConfigDir())).toBe(true);
    expect(getGlobalConfigPath()).toBe(path.join(getGlobalConfigDir(), 'config.json'));
  });

  it('temporarily honors deprecated AGENTUSE_CONFIG before AGENTUSE_CONFIG_DIR', () => {
    process.env.AGENTUSE_CONFIG_DIR = '/tmp/agentuse-profile';
    process.env.AGENTUSE_CONFIG = '/tmp/custom-config.json';
    expect(getGlobalConfigPath()).toBe('/tmp/custom-config.json');
  });

  it('resolves relative AGENTUSE_CONFIG to absolute', () => {
    process.env.AGENTUSE_CONFIG = './relative.json';
    expect(path.isAbsolute(getGlobalConfigPath())).toBe(true);
  });

  it('returns ~/.agentuse/.env by default for server env', () => {
    expect(getGlobalEnvPath()).toBe(path.join(os.homedir(), '.agentuse', '.env'));
  });

  it('temporarily honors deprecated AGENTUSE_ENV before AGENTUSE_CONFIG_DIR', () => {
    process.env.AGENTUSE_CONFIG_DIR = '/tmp/agentuse-profile';
    process.env.AGENTUSE_ENV = '/tmp/custom-agentuse.env';
    expect(getGlobalEnvPath()).toBe('/tmp/custom-agentuse.env');
  });
});

describe('loadGlobalEnv', () => {
  const originalConfigDir = process.env.AGENTUSE_CONFIG_DIR;
  const originalAgentuseEnv = process.env.AGENTUSE_ENV;
  const originalValue = process.env.AGENTUSE_TEST_GLOBAL_ENV;

  beforeEach(() => {
    delete process.env.AGENTUSE_CONFIG_DIR;
    delete process.env.AGENTUSE_ENV;
  });

  afterEach(() => {
    if (originalConfigDir === undefined) delete process.env.AGENTUSE_CONFIG_DIR;
    else process.env.AGENTUSE_CONFIG_DIR = originalConfigDir;
    if (originalAgentuseEnv === undefined) delete process.env.AGENTUSE_ENV;
    else process.env.AGENTUSE_ENV = originalAgentuseEnv;
    if (originalValue === undefined) delete process.env.AGENTUSE_TEST_GLOBAL_ENV;
    else process.env.AGENTUSE_TEST_GLOBAL_ENV = originalValue;
  });

  it('loads variables from AGENTUSE_ENV without overriding existing env by default', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentuse-env-'));
    const file = path.join(dir, '.env');
    fs.writeFileSync(file, 'AGENTUSE_TEST_GLOBAL_ENV=from-file\n');
    process.env.AGENTUSE_ENV = file;
    process.env.AGENTUSE_TEST_GLOBAL_ENV = 'already-set';

    expect(loadGlobalEnv()).toBe(file);
    expect(process.env.AGENTUSE_TEST_GLOBAL_ENV).toBe('already-set');
  });

  it('loads .env from AGENTUSE_CONFIG_DIR', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentuse-env-dir-'));
    const file = path.join(dir, '.env');
    fs.writeFileSync(file, 'AGENTUSE_TEST_GLOBAL_ENV=from-config-dir\n');
    process.env.AGENTUSE_CONFIG_DIR = dir;
    delete process.env.AGENTUSE_TEST_GLOBAL_ENV;

    expect(loadGlobalEnv()).toBe(file);
    expect(process.env.AGENTUSE_TEST_GLOBAL_ENV).toBe('from-config-dir');
  });

  it('returns undefined when the global env file does not exist', () => {
    const file = path.join(os.tmpdir(), `missing-agentuse-env-${Date.now()}`);
    process.env.AGENTUSE_ENV = file;
    delete process.env.AGENTUSE_TEST_GLOBAL_ENV;

    expect(loadGlobalEnv()).toBeUndefined();
    expect(process.env.AGENTUSE_TEST_GLOBAL_ENV).toBeUndefined();
  });
});

describe('expandHome', () => {
  it('expands leading ~/', () => {
    expect(expandHome('~/foo/bar')).toBe(path.join(os.homedir(), 'foo/bar'));
  });
  it('expands bare ~', () => {
    expect(expandHome('~')).toBe(os.homedir());
  });
  it('leaves absolute paths alone', () => {
    expect(expandHome('/abs/path')).toBe('/abs/path');
  });
  it('leaves paths that merely contain ~ alone', () => {
    expect(expandHome('/foo~/bar')).toBe('/foo~/bar');
  });
});

describe('loadGlobalConfig', () => {
  it('returns null when file does not exist', () => {
    const file = path.join(os.tmpdir(), `nonexistent-${Date.now()}.json`);
    expect(loadGlobalConfig(file)).toBeNull();
  });

  it('loads a valid minimal config', () => {
    const file = makeTmpConfig({
      serve: {
        projects: [{ path: '~/work/a' }, { id: 'docs', path: '/tmp/docs' }],
        default: 'docs',
      },
    });
    const cfg = loadGlobalConfig(file);
    expect(cfg?.serve?.projects).toHaveLength(2);
    expect(cfg?.serve?.projects?.[0]).toEqual({ path: '~/work/a' });
    expect(cfg?.serve?.projects?.[1]).toEqual({ id: 'docs', path: '/tmp/docs' });
    expect(cfg?.serve?.default).toBe('docs');
  });

  it('loads all serve fields', () => {
    const file = makeTmpConfig({
      serve: {
        port: 8080,
        host: '0.0.0.0',
        publicUrl: 'https://agentuse.example.com',
        auth: false,
        logFile: false,
        hideAgentSource: true,
      },
    });
    const cfg = loadGlobalConfig(file);
    expect(cfg?.serve?.port).toBe(8080);
    expect(cfg?.serve?.host).toBe('0.0.0.0');
    expect(cfg?.serve?.publicUrl).toBe('https://agentuse.example.com');
    expect(cfg?.serve?.auth).toBe(false);
    expect(cfg?.serve?.logFile).toBe(false);
    expect(cfg?.serve?.hideAgentSource).toBe(true);
  });

  it('loads and trims serve.brand.name', () => {
    const file = makeTmpConfig({ serve: { brand: { name: '  Kettlebase  ' } } });
    expect(loadGlobalConfig(file)?.serve?.brand?.name).toBe('Kettlebase');
  });

  it('throws when serve.brand is not an object', () => {
    const file = makeTmpConfig({ serve: { brand: 'Kettlebase' } });
    expect(() => loadGlobalConfig(file)).toThrow(/`serve.brand` must be an object/);
  });

  it('throws on empty serve.brand.name', () => {
    const file = makeTmpConfig({ serve: { brand: { name: '   ' } } });
    expect(() => loadGlobalConfig(file)).toThrow(/serve.brand.name/);
  });

  it('throws on overlong serve.brand.name', () => {
    const file = makeTmpConfig({ serve: { brand: { name: 'x'.repeat(61) } } });
    expect(() => loadGlobalConfig(file)).toThrow(/60 characters/);
  });

  it('loads and trims serve.terms values', () => {
    const file = makeTmpConfig({ serve: { terms: { project: ' department ', folder: 'team' } } });
    const cfg = loadGlobalConfig(file);
    expect(cfg?.serve?.terms).toEqual({ project: 'department', folder: 'team' });
  });

  it('accepts an explicit singular|plural term value', () => {
    const file = makeTmpConfig({ serve: { terms: { project: 'company|companies' } } });
    expect(loadGlobalConfig(file)?.serve?.terms?.project).toBe('company|companies');
  });

  it('throws when serve.terms is not an object', () => {
    const file = makeTmpConfig({ serve: { terms: 'department' } });
    expect(() => loadGlobalConfig(file)).toThrow(/`serve.terms` must be an object/);
  });

  it('throws on an unknown serve.terms key', () => {
    const file = makeTmpConfig({ serve: { terms: { agent: 'teammate' } } });
    expect(() => loadGlobalConfig(file)).toThrow(/serve.terms.agent/);
  });

  it('throws on empty or overlong serve.terms values', () => {
    expect(() => loadGlobalConfig(makeTmpConfig({ serve: { terms: { project: '  ' } } }))).toThrow(/serve.terms.project/);
    expect(() => loadGlobalConfig(makeTmpConfig({ serve: { terms: { project: 'x'.repeat(41) } } }))).toThrow(/40 characters/);
  });

  it('returns empty object when file has no serve section', () => {
    const file = makeTmpConfig({});
    expect(loadGlobalConfig(file)).toEqual({});
  });

  it('throws on invalid JSON', () => {
    const file = makeTmpConfig('{ not json');
    expect(() => loadGlobalConfig(file)).toThrow(/Invalid JSON/);
  });

  it('throws when root is not an object', () => {
    const file = makeTmpConfig('[]');
    expect(() => loadGlobalConfig(file)).toThrow(/root must be a JSON object/);
  });

  it('throws when serve is not an object', () => {
    const file = makeTmpConfig({ serve: 'oops' });
    expect(() => loadGlobalConfig(file)).toThrow(/`serve` must be an object/);
  });

  it('throws when projects is not an array', () => {
    const file = makeTmpConfig({ serve: { projects: {} } });
    expect(() => loadGlobalConfig(file)).toThrow(/`serve.projects` must be an array/);
  });

  it('throws when a project is missing path', () => {
    const file = makeTmpConfig({ serve: { projects: [{ id: 'x' }] } });
    expect(() => loadGlobalConfig(file)).toThrow(/serve.projects\[0\].path is required/);
  });

  it('throws when a project id is empty', () => {
    const file = makeTmpConfig({ serve: { projects: [{ id: '', path: '/tmp' }] } });
    expect(() => loadGlobalConfig(file)).toThrow(/serve.projects\[0\].id/);
  });

  it('throws on invalid port', () => {
    const file = makeTmpConfig({ serve: { port: 70000 } });
    expect(() => loadGlobalConfig(file)).toThrow(/serve.port/);
  });

  it('throws on non-integer port', () => {
    const file = makeTmpConfig({ serve: { port: 3.14 } });
    expect(() => loadGlobalConfig(file)).toThrow(/serve.port/);
  });

  it('throws on non-boolean auth', () => {
    const file = makeTmpConfig({ serve: { auth: 'yes' } });
    expect(() => loadGlobalConfig(file)).toThrow(/serve.auth/);
  });

  it('throws on non-boolean hideAgentSource', () => {
    const file = makeTmpConfig({ serve: { hideAgentSource: 'yes' } });
    expect(() => loadGlobalConfig(file)).toThrow(/serve.hideAgentSource/);
  });

  it('throws on invalid publicUrl', () => {
    const file = makeTmpConfig({ serve: { publicUrl: 'not a url' } });
    expect(() => loadGlobalConfig(file)).toThrow(/serve.publicUrl/);
  });

  it('throws on empty default string', () => {
    const file = makeTmpConfig({ serve: { default: '' } });
    expect(() => loadGlobalConfig(file)).toThrow(/serve.default/);
  });

  it('loads an env block', () => {
    const file = makeTmpConfig({
      env: { AGENTUSE_MOCK_MODEL: 'anthropic:claude-haiku-4-5', FOO: 'bar' },
    });
    expect(loadGlobalConfig(file)?.env).toEqual({
      AGENTUSE_MOCK_MODEL: 'anthropic:claude-haiku-4-5',
      FOO: 'bar',
    });
  });

  it('loads an env-only config (no serve section)', () => {
    const file = makeTmpConfig({ env: { FOO: 'bar' } });
    const cfg = loadGlobalConfig(file);
    expect(cfg?.env).toEqual({ FOO: 'bar' });
    expect(cfg?.serve).toBeUndefined();
  });

  it('throws when env is not an object', () => {
    const file = makeTmpConfig({ env: 'oops' });
    expect(() => loadGlobalConfig(file)).toThrow(/`env` must be an object/);
  });

  it('throws when an env value is not a string', () => {
    const file = makeTmpConfig({ env: { FOO: 123 } });
    expect(() => loadGlobalConfig(file)).toThrow(/env.FOO must be a string/);
  });
});

describe('applyGlobalConfigEnv', () => {
  const KEY = 'AGENTUSE_TEST_CONFIG_ENV';
  const original = process.env[KEY];
  afterEach(() => {
    if (original === undefined) delete process.env[KEY];
    else process.env[KEY] = original;
  });

  it('sets variables not already present and returns applied keys', () => {
    delete process.env[KEY];
    const applied = applyGlobalConfigEnv({ env: { [KEY]: 'from-config' } });
    expect(applied).toEqual([KEY]);
    expect(process.env[KEY]).toBe('from-config');
  });

  it('does not override an already-set variable (shell/.env win)', () => {
    process.env[KEY] = 'already-set';
    const applied = applyGlobalConfigEnv({ env: { [KEY]: 'from-config' } });
    expect(applied).toEqual([]);
    expect(process.env[KEY]).toBe('already-set');
  });

  it('returns [] when there is no env block', () => {
    expect(applyGlobalConfigEnv({})).toEqual([]);
    expect(applyGlobalConfigEnv(null)).toEqual([]);
  });
});

describe('loadGlobalConfig honors AGENTUSE_CONFIG when no path arg', () => {
  const original = process.env.AGENTUSE_CONFIG;
  let file: string;

  beforeEach(() => {
    file = makeTmpConfig({ serve: { port: 9999 } });
    process.env.AGENTUSE_CONFIG = file;
  });

  afterEach(() => {
    if (original === undefined) delete process.env.AGENTUSE_CONFIG;
    else process.env.AGENTUSE_CONFIG = original;
  });

  it('reads from AGENTUSE_CONFIG when no explicit path passed', () => {
    expect(loadGlobalConfig()?.serve?.port).toBe(9999);
  });
});

describe('loadGlobalConfig honors AGENTUSE_CONFIG_DIR when no path arg', () => {
  const originalConfigDir = process.env.AGENTUSE_CONFIG_DIR;
  const originalConfig = process.env.AGENTUSE_CONFIG;
  let dir: string;

  beforeEach(() => {
    const file = makeTmpConfig({ serve: { port: 9998 } });
    dir = path.dirname(file);
    process.env.AGENTUSE_CONFIG_DIR = dir;
    delete process.env.AGENTUSE_CONFIG;
  });

  afterEach(() => {
    if (originalConfigDir === undefined) delete process.env.AGENTUSE_CONFIG_DIR;
    else process.env.AGENTUSE_CONFIG_DIR = originalConfigDir;
    if (originalConfig === undefined) delete process.env.AGENTUSE_CONFIG;
    else process.env.AGENTUSE_CONFIG = originalConfig;
  });

  it('reads config.json from the configured directory', () => {
    expect(loadGlobalConfig()?.serve?.port).toBe(9998);
  });
});

describe('models config block', () => {
  it('accepts a default and a set of aliases', () => {
    const file = makeTmpConfig({
      models: {
        default: 'anthropic:claude-sonnet',
        aliases: { fast: 'anthropic:claude-haiku', smart: '@fast' },
      },
    });
    const config = loadGlobalConfig(file);
    expect(config?.models?.default).toBe('anthropic:claude-sonnet');
    expect(config?.models?.aliases).toEqual({ fast: 'anthropic:claude-haiku', smart: '@fast' });
  });

  it('trims surrounding whitespace', () => {
    const file = makeTmpConfig({ models: { default: '  openai:gpt  ', aliases: { fast: ' openai:gpt-mini ' } } });
    const config = loadGlobalConfig(file);
    expect(config?.models?.default).toBe('openai:gpt');
    expect(config?.models?.aliases?.fast).toBe('openai:gpt-mini');
  });

  it('accepts an ordered fallback alias with cooldown', () => {
    const file = makeTmpConfig({
      models: {
        aliases: {
          judgment: {
            candidates: [' anthropic:claude-opus ', 'openai:gpt'],
            cooldown: '5m',
          },
        },
      },
    });
    expect(loadGlobalConfig(file)?.models?.aliases?.judgment).toEqual({
      candidates: ['anthropic:claude-opus', 'openai:gpt'],
      cooldown: '5m',
    });
  });

  it('rejects malformed fallback aliases', () => {
    expect(() => loadGlobalConfig(makeTmpConfig({
      models: { aliases: { empty: { candidates: [] } } },
    }))).toThrow('candidates` must be a non-empty array');
    expect(() => loadGlobalConfig(makeTmpConfig({
      models: { aliases: { bad: { candidates: ['openai:gpt', 42] } } },
    }))).toThrow('candidates[1]` must be a non-empty string');
    expect(() => loadGlobalConfig(makeTmpConfig({
      models: { aliases: { bad: { candidates: ['openai:gpt'], cooldown: 'later' } } },
    }))).toThrow('Invalid duration');
    expect(() => loadGlobalConfig(makeTmpConfig({
      models: { aliases: { bad: { candidates: ['openai:gpt'], retry: 3 } } },
    }))).toThrow('unknown key');
  });

  it('rejects a non-object models block', () => {
    expect(() => loadGlobalConfig(makeTmpConfig({ models: 'anthropic:claude-sonnet' }))).toThrow(
      '`models` must be an object'
    );
  });

  it('rejects an empty default', () => {
    expect(() => loadGlobalConfig(makeTmpConfig({ models: { default: '   ' } }))).toThrow(
      '`models.default` must be a non-empty string'
    );
  });

  it('rejects an alias key that includes the @ sigil', () => {
    expect(() =>
      loadGlobalConfig(makeTmpConfig({ models: { aliases: { '@fast': 'openai:gpt' } } }))
    ).toThrow('must not include the @ sigil');
  });

  it('rejects an alias key that would be ambiguous to reference', () => {
    expect(() =>
      loadGlobalConfig(makeTmpConfig({ models: { aliases: { 'my model': 'openai:gpt' } } }))
    ).toThrow('must be alphanumeric');
    expect(() =>
      loadGlobalConfig(makeTmpConfig({ models: { aliases: { 'anthropic:x': 'openai:gpt' } } }))
    ).toThrow('must be alphanumeric');
  });

  it('rejects two alias keys that differ only in case', () => {
    expect(() =>
      loadGlobalConfig(makeTmpConfig({ models: { aliases: { fast: 'openai:gpt', Fast: 'openai:gpt-mini' } } }))
    ).toThrow('differ only in case');
  });

  it('rejects a non-string alias target', () => {
    expect(() =>
      loadGlobalConfig(makeTmpConfig({ models: { aliases: { fast: 42 } } }))
    ).toThrow('`models.aliases.fast` must be a non-empty string or fallback object');
  });
});

describe('loadModelSettings', () => {
  const original = process.env.AGENTUSE_CONFIG;

  afterEach(() => {
    if (original === undefined) delete process.env.AGENTUSE_CONFIG;
    else process.env.AGENTUSE_CONFIG = original;
    resetModelSettingsCache();
  });

  it('returns empty settings when no config file exists', () => {
    resetModelSettingsCache();
    const settings = loadModelSettings(path.join(os.tmpdir(), 'agentuse-does-not-exist.json'));
    expect(settings.aliases).toEqual({});
    expect(settings.default).toBeUndefined();
  });

  it('reads the models block and caches it', () => {
    const file = makeTmpConfig({ models: { default: 'openai:gpt', aliases: { fast: 'openai:gpt-mini' } } });
    resetModelSettingsCache();
    expect(loadModelSettings(file).default).toBe('openai:gpt');
    // Second call hits the mtime-keyed cache and must agree.
    expect(loadModelSettings(file).aliases.fast).toBe('openai:gpt-mini');
  });

  it('picks up an edit to the config file', () => {
    const file = makeTmpConfig({ models: { default: 'openai:gpt' } });
    resetModelSettingsCache();
    expect(loadModelSettings(file).default).toBe('openai:gpt');
    fs.writeFileSync(file, JSON.stringify({ models: { default: 'anthropic:claude-sonnet' } }));
    expect(loadModelSettings(file).default).toBe('anthropic:claude-sonnet');
  });

  it('propagates a malformed config instead of silently dropping aliases', () => {
    const file = makeTmpConfig('{ not json');
    resetModelSettingsCache();
    expect(() => loadModelSettings(file)).toThrow('Invalid JSON');
  });
});

describe('persistCodingAgentsConfig', () => {
  it('saves the hand-off terminal and keeps every other field', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentuse-terminal-config-'));
    try {
      const configPath = path.join(dir, 'config.json');
      fs.writeFileSync(configPath, JSON.stringify({ serve: { port: 12233 }, future: { kept: true } }));
      persistCodingAgentsConfig({ terminal: 'ghostty' }, configPath);
      const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      expect(saved).toEqual({ serve: { port: 12233 }, future: { kept: true }, codingAgents: { terminal: 'ghostty' } });
      expect(loadGlobalConfig(configPath)?.codingAgents).toEqual({ terminal: 'ghostty' });
      persistCodingAgentsConfig({ chat: 'codex' }, configPath);
      expect(loadGlobalConfig(configPath)?.codingAgents).toEqual({ terminal: 'ghostty', chat: 'codex' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a codingAgents section that is not an object', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentuse-terminal-config-'));
    try {
      const configPath = path.join(dir, 'config.json');
      fs.writeFileSync(configPath, JSON.stringify({ codingAgents: 'ghostty' }));
      expect(() => loadGlobalConfig(configPath)).toThrow('codingAgents');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

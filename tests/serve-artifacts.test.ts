import { describe, expect, it } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'fs';
import { join, relative } from 'path';
import { tmpdir } from 'os';
import { __testing } from '../src/cli/serve';
import { serveResolvedArtifactFile, sessionDeclaredArtifactPaths } from '../src/cli/serve/artifacts';
import { getSessionStorageDir } from '../src/storage/paths';

interface CapturedResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

function fakeResponse(): { res: never; captured: CapturedResponse } {
  const captured: CapturedResponse = { status: 0, headers: {}, body: '' };
  const res = {
    writeHead(status: number, headers?: Record<string, string>) {
      captured.status = status;
      if (headers) captured.headers = headers;
      return res;
    },
    end(body?: unknown) {
      if (body !== undefined) captured.body = Buffer.isBuffer(body) ? body.toString('utf8') : String(body);
    },
  };
  return { res: res as never, captured };
}

describe('serveSessionArtifact', () => {
  it('renders a markdown artifact as a themed HTML document', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentuse-artifact-'));
    try {
      mkdirSync(join(root, '.agentuse/artifacts'), { recursive: true });
      writeFileSync(join(root, '.agentuse/artifacts/report.md'), '# Hello\n\n- one\n- two\n');
      const { res, captured } = fakeResponse();
      await __testing.serveSessionArtifact(res, root, '.agentuse/artifacts/report.md');
      expect(captured.status).toBe(200);
      expect(captured.headers['Content-Type']).toContain('text/html');
      expect(captured.body).toContain('content-markdown');
      expect(captured.body).toContain('<h2>Hello</h2>');
      expect(captured.body).toContain('<li>one</li>');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('renders YAML frontmatter as a metadata table above the body', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentuse-artifact-'));
    try {
      mkdirSync(join(root, '.agentuse/artifacts'), { recursive: true });
      writeFileSync(
        join(root, '.agentuse/artifacts/report.md'),
        '---\ntitle: Weekly Report\ntags:\n  - ops\n  - finance\n---\n\n# Body\n\nHello world.\n',
      );
      const { res, captured } = fakeResponse();
      await __testing.serveSessionArtifact(res, root, '.agentuse/artifacts/report.md');
      expect(captured.status).toBe(200);
      // Frontmatter becomes a table, not raw `---` paragraphs.
      expect(captured.body).toContain('class="content-frontmatter"');
      expect(captured.body).toContain('<th>title</th>');
      expect(captured.body).toContain('Weekly Report');
      expect(captured.body).toContain('class="fm-chip"');
      expect(captured.body).toContain('ops');
      // The body still renders normally and the delimiters are gone from prose.
      expect(captured.body).toContain('<h2>Body</h2>');
      expect(captured.body).not.toContain('<p>---</p>');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('renders a .agentuse artifact as markdown with a frontmatter table', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentuse-artifact-'));
    try {
      mkdirSync(join(root, 'agents'), { recursive: true });
      writeFileSync(
        join(root, 'agents/growth.agentuse'),
        '---\nname: x-growth-manager\nmodel: anthropic:claude-opus-4-8\n---\n\n# Mission\n\nGrow the account.\n',
      );
      const { res, captured } = fakeResponse();
      await __testing.serveSessionArtifact(res, root, 'agents/growth.agentuse');
      expect(captured.status).toBe(200);
      expect(captured.headers['Content-Type']).toContain('text/html');
      expect(captured.headers['Content-Disposition']).toBeUndefined();
      expect(captured.body).toContain('class="content-frontmatter"');
      expect(captured.body).toContain('x-growth-manager');
      expect(captured.body).toContain('<h2>Mission</h2>');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('previews any UTF-8 text file regardless of extension (content sniff)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentuse-artifact-'));
    try {
      mkdirSync(join(root, 'out'), { recursive: true });
      writeFileSync(join(root, 'out/config.toml'), '[server]\nport = 8080\n');
      const { res, captured } = fakeResponse();
      await __testing.serveSessionArtifact(res, root, 'out/config.toml');
      expect(captured.status).toBe(200);
      expect(captured.headers['Content-Type']).toContain('text/html');
      expect(captured.headers['Content-Disposition']).toBeUndefined();
      expect(captured.body).toContain('artifact-raw');
      expect(captured.body).toContain('port = 8080');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('downloads binary content instead of previewing it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentuse-artifact-'));
    try {
      mkdirSync(join(root, 'out'), { recursive: true });
      writeFileSync(join(root, 'out/data.bin'), Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x00]));
      const { res, captured } = fakeResponse();
      await __testing.serveSessionArtifact(res, root, 'out/data.bin');
      expect(captured.status).toBe(200);
      expect(captured.headers['Content-Type']).toBe('application/octet-stream');
      expect(captured.headers['Content-Disposition']).toContain('attachment');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('downloads non-UTF-8 text-like content rather than rendering mojibake', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentuse-artifact-'));
    try {
      mkdirSync(join(root, 'out'), { recursive: true });
      // Latin-1 encoded "café" is invalid UTF-8 but contains no NUL bytes.
      writeFileSync(join(root, 'out/legacy.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
      const { res, captured } = fakeResponse();
      await __testing.serveSessionArtifact(res, root, 'out/legacy.txt');
      expect(captured.status).toBe(200);
      expect(captured.headers['Content-Disposition']).toContain('attachment');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('renders markdown without frontmatter unchanged', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentuse-artifact-'));
    try {
      mkdirSync(join(root, '.agentuse/artifacts'), { recursive: true });
      writeFileSync(join(root, '.agentuse/artifacts/plain.md'), '# Hello\n\nNo frontmatter here.\n');
      const { res, captured } = fakeResponse();
      await __testing.serveSessionArtifact(res, root, '.agentuse/artifacts/plain.md');
      expect(captured.status).toBe(200);
      // The CSS class is defined in <style>, but no table element is emitted.
      expect(captured.body).not.toContain('<table class="content-frontmatter">');
      expect(captured.body).toContain('<h2>Hello</h2>');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('bakes the passed theme into data-theme and drops the detection script', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentuse-artifact-'));
    try {
      mkdirSync(join(root, '.agentuse/artifacts'), { recursive: true });
      writeFileSync(join(root, '.agentuse/artifacts/report.md'), '# Hi\n');

      const light = fakeResponse();
      await __testing.serveSessionArtifact(light.res, root, '.agentuse/artifacts/report.md', 'light');
      expect(light.captured.body).toContain('<html data-theme="light">');
      expect(light.captured.body).not.toContain('prefers-color-scheme');

      // No/invalid theme falls back to dark with the progressive-enhancement script.
      const none = fakeResponse();
      await __testing.serveSessionArtifact(none.res, root, '.agentuse/artifacts/report.md');
      expect(none.captured.body).toContain('<html data-theme="dark">');
      expect(none.captured.body).toContain('prefers-color-scheme');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('serves an html artifact raw for the iframe', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentuse-artifact-'));
    try {
      mkdirSync(join(root, '.agentuse/artifacts'), { recursive: true });
      writeFileSync(join(root, '.agentuse/artifacts/page.html'), '<!doctype html><h1>Hi</h1>');
      const { res, captured } = fakeResponse();
      await __testing.serveSessionArtifact(res, root, '.agentuse/artifacts/page.html');
      expect(captured.status).toBe(200);
      expect(captured.headers['Content-Type']).toContain('text/html');
      expect(captured.headers['X-Content-Type-Options']).toBe('nosniff');
      expect(captured.body).toBe('<!doctype html><h1>Hi</h1>');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('sends a network-blocking CSP with html artifacts and a CSP meta in rendered docs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentuse-artifact-'));
    try {
      mkdirSync(join(root, '.agentuse/artifacts'), { recursive: true });
      writeFileSync(join(root, '.agentuse/artifacts/page.html'), '<!doctype html><h1>Hi</h1>');
      writeFileSync(join(root, '.agentuse/artifacts/doc.md'), '# Hi\n');

      const html = fakeResponse();
      await __testing.serveSessionArtifact(html.res, root, '.agentuse/artifacts/page.html');
      // Inline scripts run, but no network egress and no remote code.
      expect(html.captured.headers['Content-Security-Policy']).toContain("connect-src 'none'");
      expect(html.captured.headers['Content-Security-Policy']).toContain("script-src 'unsafe-inline'");

      // Generated markdown docs carry the same policy via a meta tag.
      const md = fakeResponse();
      await __testing.serveSessionArtifact(md.res, root, '.agentuse/artifacts/doc.md');
      expect(md.captured.body).toContain('http-equiv="Content-Security-Policy"');
      expect(md.captured.body).toContain("connect-src 'none'");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('blocks script execution in svg artifacts via CSP', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentuse-artifact-'));
    try {
      mkdirSync(join(root, '.agentuse/artifacts'), { recursive: true });
      writeFileSync(
        join(root, '.agentuse/artifacts/chart.svg'),
        '<svg xmlns="http://www.w3.org/2000/svg"><script>fetch("https://evil")</script></svg>',
      );
      const { res, captured } = fakeResponse();
      await __testing.serveSessionArtifact(res, root, '.agentuse/artifacts/chart.svg');
      expect(captured.headers['Content-Type']).toContain('image/svg+xml');
      // default-src 'none' with no script-src => scripts in the SVG never run.
      expect(captured.headers['Content-Security-Policy']).toContain("default-src 'none'");
      expect(captured.headers['Content-Security-Policy']).not.toContain("script-src 'unsafe-inline'");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses path traversal outside the project root', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentuse-artifact-'));
    try {
      const { res, captured } = fakeResponse();
      await __testing.serveSessionArtifact(res, root, '../../../../etc/passwd');
      expect(captured.status).toBe(403);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses to serve dotenv and internal session state', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentuse-artifact-'));
    try {
      writeFileSync(join(root, '.env'), 'SECRET=shh');
      mkdirSync(join(root, '.agentuse/store'), { recursive: true });
      writeFileSync(join(root, '.agentuse/store/data.json'), '{"k":"v"}');

      const env = fakeResponse();
      await __testing.serveSessionArtifact(env.res, root, '.env');
      expect(env.captured.status).toBe(403);

      const store = fakeResponse();
      await __testing.serveSessionArtifact(store.res, root, '.agentuse/store/data.json');
      expect(store.captured.status).toBe(403);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses secret and internal paths reached through in-project symlinks', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentuse-artifact-'));
    try {
      writeFileSync(join(root, '.env'), 'DOTENV_SECRET=shh');
      mkdirSync(join(root, '.git'), { recursive: true });
      writeFileSync(join(root, '.git/config'), 'GIT_SECRET=shh');
      mkdirSync(join(root, '.agentuse/store'), { recursive: true });
      writeFileSync(join(root, '.agentuse/store/data.json'), 'STORE_SECRET=shh');
      mkdirSync(join(root, 'review'), { recursive: true });

      const aliases = [
        ['review/env.md', '.env'],
        ['review/git.md', '.git/config'],
        ['review/store.md', '.agentuse/store/data.json'],
      ] as const;
      for (const [alias, target] of aliases) {
        symlinkSync(join(root, target), join(root, alias));
        const { res, captured } = fakeResponse();
        await __testing.serveSessionArtifact(res, root, alias);
        expect(captured.status).toBe(403);
        expect(captured.body).not.toContain('SECRET=shh');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('404s when the artifact file is missing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentuse-artifact-'));
    try {
      const { res, captured } = fakeResponse();
      await __testing.serveSessionArtifact(res, root, '.agentuse/artifacts/nope.md');
      expect(captured.status).toBe(404);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not fall back to a live file when an immutable snapshot is missing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentuse-artifact-'));
    try {
      mkdirSync(join(root, 'review'), { recursive: true });
      writeFileSync(join(root, 'review/plan.md'), 'mutable live contents');
      const { res, captured } = fakeResponse();
      await __testing.serveSessionArtifact(
        res,
        root,
        'review/plan.md',
        undefined,
        {
          sessionId: '01KMISSINGSNAPSHOT0000000000',
          snapHash: '0123456789abcdef',
        }
      );
      expect(captured.status).toBe(410);
      expect(captured.body).toContain('live workspace file was not substituted');
      expect(captured.body).not.toContain('mutable live contents');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('names a reviewed snapshot after the file, not its storage hash', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentuse-artifact-'));
    try {
      writeFileSync(join(root, '0123456789abcdef.md'), '# Reviewed');
      const { res, captured } = fakeResponse();
      await serveResolvedArtifactFile(res, join(root, '0123456789abcdef.md'), 'light', undefined, 'plan.md');
      expect(captured.body).toContain('<title>plan.md</title>');
      expect(captured.body).not.toContain('0123456789abcdef');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('serves session-local full tool output artifacts from storage', async () => {
    const originalXdg = process.env.XDG_DATA_HOME;
    const dataHome = mkdtempSync(join(tmpdir(), 'agentuse-tool-artifact-data-'));
    const root = mkdtempSync(join(tmpdir(), 'agentuse-tool-artifact-project-'));
    process.env.XDG_DATA_HOME = dataHome;
    try {
      const sessionId = '01KTOOLARTIFACTSESSION000000';
      const storageDir = await getSessionStorageDir(root);
      const artifactDir = join(storageDir, `${sessionId}-agents-review`, 'message-1', 'artifact');
      mkdirSync(artifactDir, { recursive: true });
      const artifactPath = join(artifactDir, 'tool-output-tools__bash.txt');
      writeFileSync(artifactPath, 'full stdout\nfull stderr\n');

      const { res, captured } = fakeResponse();
      await __testing.serveSessionToolOutputArtifact(res, root, sessionId, relative(storageDir, artifactPath));

      expect(captured.status).toBe(200);
      expect(captured.headers['Content-Type']).toContain('text/html');
      expect(captured.body).toContain('full stdout');
      expect(captured.body).toContain('full stderr');
    } finally {
      if (originalXdg === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = originalXdg;
      rmSync(dataHome, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses tool output artifacts that do not belong to the requested session', async () => {
    const originalXdg = process.env.XDG_DATA_HOME;
    const dataHome = mkdtempSync(join(tmpdir(), 'agentuse-tool-artifact-data-'));
    const root = mkdtempSync(join(tmpdir(), 'agentuse-tool-artifact-project-'));
    process.env.XDG_DATA_HOME = dataHome;
    try {
      const storageDir = await getSessionStorageDir(root);
      const artifactDir = join(storageDir, '01KOTHERSESSION000000000000-agents-review', 'message-1', 'artifact');
      mkdirSync(artifactDir, { recursive: true });
      const artifactPath = join(artifactDir, 'tool-output-tools__bash.txt');
      writeFileSync(artifactPath, 'wrong session');

      const { res, captured } = fakeResponse();
      await __testing.serveSessionToolOutputArtifact(res, root, '01KREQUESTEDSESSION000000000', relative(storageDir, artifactPath));

      expect(captured.status).toBe(403);
    } finally {
      if (originalXdg === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = originalXdg;
      rmSync(dataHome, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('session link artifact scope', () => {
  it('serves only files the session declared', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentuse-artifact-scope-'));
    try {
      mkdirSync(join(root, '.agentuse/artifacts'), { recursive: true });
      writeFileSync(join(root, '.agentuse/artifacts/report.md'), '# Report\n');
      writeFileSync(join(root, 'plan.md'), '# Plan\n');
      writeFileSync(join(root, 'snap.png'), 'png');
      writeFileSync(join(root, 'saved.html'), '<p>saved</p>');
      writeFileSync(join(root, '.npmrc'), 'token=secret\n');
      const declaredPaths = sessionDeclaredArtifactPaths(
        root,
        [
          { details: { artifactPaths: ['plan.md'], artifactSnapshots: [{ path: 'snap.png' }] } },
          { details: { savedArtifact: { path: 'saved.html' } } },
          {},
        ],
        ['.agentuse/artifacts/report.md'],
      );

      for (const path of ['plan.md', 'snap.png', 'saved.html', '.agentuse/artifacts/report.md', encodeURIComponent('plan.md')]) {
        const { res, captured } = fakeResponse();
        await __testing.serveSessionArtifact(res, root, path, undefined, { declaredPaths });
        expect(captured.status).toBe(200);
      }
      for (const path of ['.npmrc', 'hello.agentuse', './plan.md/../.npmrc']) {
        const { res, captured } = fakeResponse();
        await __testing.serveSessionArtifact(res, root, path, undefined, { declaredPaths });
        expect(captured.status).toBe(403);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

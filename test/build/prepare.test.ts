import { execFile } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

import manifest from '../../package.json';

const run = promisify(execFile);
const views = ['options', 'panel', 'popup'];

/** Use a real child process to check exit status, generated paths and development symlinks together. */
async function withExtension(check: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'trakt-build-'));
  try {
    await copyFile('package.json', join(root, 'package.json'));
    await cp('scripts', join(root, 'scripts'), { recursive: true });
    await symlink(resolve('node_modules'), join(root, 'node_modules'), 'junction');
    await mkdir(join(root, 'icons'));
    await writeFile(join(root, 'icons/icon-512.png'), 'icon');
    await mkdir(join(root, 'src/assets'), { recursive: true });
    await mkdir(join(root, 'src/i18n/en/nested'), { recursive: true });
    await writeFile(join(root, 'src/i18n/en/nested/file.json'), '{"title":{"message":"Title"}}');
    await writeFile(join(root, 'src/i18n/en/other.json'), '{"open":{"message":"Open"}}');
    await cp('src/views', join(root, 'src/views'), { recursive: true });
    await check(root);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

/** Run the same TypeScript entry point as the dist script, without clearing output between watch events. */
async function prepare(root: string, { mode = 'production', port = '', base = '' } = {}) {
  await run(process.execPath, [resolve('node_modules/esno/esno.js'), 'scripts/prepare.ts'], {
    cwd: root,
    env: { ...process.env, NODE_ENV: mode, PORT: port, VITE_BASE: base },
    timeout: 5000,
  });
}

describe('extension preparation', () => {
  it('writes the required files without development permissions (#248)', async () => {
    expect.assertions(4);
    await withExtension(async root => {
      await prepare(root, { port: '44339' });
      const output = join(root, 'dist');
      const extension = await readFile(join(output, 'manifest.json'), 'utf8');
      expect(JSON.parse(extension)).toMatchObject({ default_locale: 'en', version: manifest.version });
      expect(extension).not.toContain('localhost');
      await expect(readFile(join(output, 'icons/icon-512.png'), 'utf8')).resolves.toBe('icon');
      const messages = await readFile(join(output, '_locales/en/messages.json'), 'utf8');
      expect(JSON.parse(messages)).toStrictEqual({ title: { message: 'Title' }, open: { message: 'Open' } });
    });
  });

  it('rejects a missing manifest icon even when the icon directory exists (#248)', async () => {
    expect.assertions(1);
    await withExtension(async root => {
      await rm(join(root, 'icons/icon-512.png'));
      await expect(prepare(root)).rejects.toMatchObject({ code: 1, stderr: expect.stringMatching(/ENOENT.*icon-512\.png/) });
    });
  });

  it.each([
    { contents: '{', diagnostic: 'SyntaxError' },
    { contents: '{}', diagnostic: 'Empty or invalid English locale' },
    { contents: '{"title":{}}', diagnostic: 'Invalid English message for title' },
  ])('rejects an unusable English catalog with $diagnostic (#248)', async ({ contents, diagnostic }) => {
    expect.assertions(3);
    await withExtension(async root => {
      await prepare(root);
      const directory = join(root, 'dist/_locales/en');
      const catalog = join(directory, 'messages.json');
      const previous = await readFile(catalog, 'utf8');
      await rm(join(root, 'src/i18n/en/other.json'));
      await writeFile(join(root, 'src/i18n/en/nested/file.json'), contents);
      await expect(prepare(root)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining(diagnostic) });
      await expect(readFile(catalog, 'utf8')).resolves.toBe(previous);
      await expect(readdir(directory)).resolves.toStrictEqual(['messages.json']);
    });
  });

  it.each([
    { port: '', expected: '3303', base: '' },
    { port: '44339', expected: '44339', base: '' },
    { port: '44340', expected: '44340', base: '/trakt-extension/' },
  ])('uses the manifest origin on port $expected for each view across rebuilds (#249)', async ({ port, expected, base }) => {
    expect.assertions(5);
    await withExtension(async root => {
      const options = { mode: 'development', port, base };
      await prepare(root, options);
      await writeFile(join(root, 'package.json'), JSON.stringify({ ...manifest, version: '1.36.55' }));
      await prepare(root, options);
      await expect(realpath(join(root, 'dist/icons'))).resolves.toBe(await realpath(join(root, 'icons')));
      await expect(realpath(join(root, 'dist/assets'))).resolves.toBe(await realpath(join(root, 'src/assets')));
      const origin = `http://localhost:${expected}`;
      const extension = await readFile(join(root, 'dist/manifest.json'), 'utf8');
      expect(JSON.parse(extension)).toMatchObject({ version: '1.36.55' });
      expect(extension).toContain(`script-src 'self' ${origin}`);
      const scripts = await Promise.all(
        views.map(async view => {
          const html = await readFile(join(root, 'dist/views', view, 'index.html'), 'utf8');
          return [...html.matchAll(/<script [^>]*src="([^"]+)"/g)].map(([, source]) => source);
        }),
      );
      const server = origin + (base || '/');
      expect(scripts).toStrictEqual(views.map(view => [`${server}@vite/client`, `${server}views/${view}/main.ts`]));
    });
  });
});

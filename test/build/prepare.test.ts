import { copyFile, cp, mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { env } from 'node:process';

import { describe, expect, it } from 'vitest';

import manifest from '../../package.json';
import { run, withWorkspace } from '../command';

const views = ['options', 'panel', 'popup'];

/** Supply the required files and separate locale fragments for the merge check. */
async function seedAssets(root: string): Promise<void> {
  await mkdir(path.join(root, 'icons'));
  await writeFile(path.join(root, 'icons/icon-512.png'), 'icon');
  await mkdir(path.join(root, 'src/assets'), { recursive: true });
  await mkdir(path.join(root, 'src/i18n/en/nested'), { recursive: true });
  await writeFile(path.join(root, 'src/i18n/en/nested/file.json'), '{"title":{"message":"Title"}}');
  await writeFile(path.join(root, 'src/i18n/en/other.json'), '{"open":{"message":"Open"}}');
}

/** Use a real child process to check exit status, generated paths and development symlinks together. */
async function withExtension(check: (root: string) => Promise<void>): Promise<void> {
  await withWorkspace('trakt-build-', async root => {
    await copyFile('package.json', path.join(root, 'package.json'));
    await cp('scripts', path.join(root, 'scripts'), { recursive: true });
    await symlink(path.resolve('node_modules'), path.join(root, 'node_modules'), 'junction');
    await seedAssets(root);
    await cp('src/views', path.join(root, 'src/views'), { recursive: true });
    await check(root);
  });
}

/** Run the same TypeScript entry point as the dist script, without clearing output between watch events. */
async function prepare(root: string, { mode = 'production', port = '', base = '' } = {}): Promise<void> {
  await run(process.execPath, [path.resolve('node_modules/esno/esno.js'), 'scripts/prepare.ts'], {
    cwd: root,
    env: { ...env, NODE_ENV: mode, PORT: port, VITE_BASE: base },
    timeout: 5000,
  });
}

/** Repeated rebuilds must preserve both development symlink targets. */
async function checkLinks(root: string): Promise<void> {
  await expect(realpath(path.join(root, 'dist/icons'))).resolves.toBe(await realpath(path.join(root, 'icons')));
  await expect(realpath(path.join(root, 'dist/assets'))).resolves.toBe(await realpath(path.join(root, 'src/assets')));
}

/** Read the module URLs that Chrome will load, in document order. */
async function viewScripts(root: string): Promise<string[][]> {
  return Promise.all(
    views.map(async view => {
      const html = await readFile(path.join(root, 'dist/views', view, 'index.html'), 'utf8');
      return [...html.matchAll(/<script [^>]*src="(?<source>[^"]+)"/gu)].map(([, source]) => source);
    }),
  );
}

describe('extension preparation', () => {
  it('writes the required files without development permissions (#248)', async () => {
    expect.assertions(5);
    await withExtension(async root => {
      await prepare(root, { port: '44339' });
      const output = path.join(root, 'dist');
      const extension = await readFile(path.join(output, 'manifest.json'), 'utf8');
      expect(JSON.parse(extension)).toMatchObject({ default_locale: 'en', version: manifest.version });
      const matches: unknown = expect.arrayContaining(['https://auth.trakt.tv/*']);
      expect(JSON.parse(extension)).toMatchObject({
        web_accessible_resources: [{ resources: ['/views/options/index.html'], matches }],
      });
      expect(extension).not.toContain('localhost');
      await expect(readFile(path.join(output, 'icons/icon-512.png'), 'utf8')).resolves.toBe('icon');
      const messages = await readFile(path.join(output, '_locales/en/messages.json'), 'utf8');
      expect(messages.trim()).toBe('{"title":{"message":"Title"},"open":{"message":"Open"}}');
    });
  });

  it('rejects a missing manifest icon even when the icon directory exists (#248)', async () => {
    expect.assertions(1);
    await withExtension(async root => {
      await rm(path.join(root, 'icons/icon-512.png'));
      const stderr: unknown = expect.stringMatching(/ENOENT.*icon-512\.png/u);
      await expect(prepare(root)).rejects.toMatchObject({ code: 1, stderr });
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
      const directory = path.join(root, 'dist/_locales/en');
      const catalog = path.join(directory, 'messages.json');
      const previous = await readFile(catalog, 'utf8');
      await rm(path.join(root, 'src/i18n/en/other.json'));
      await writeFile(path.join(root, 'src/i18n/en/nested/file.json'), contents);
      const stderr: unknown = expect.stringContaining(diagnostic);
      await expect(prepare(root)).rejects.toMatchObject({ code: 1, stderr });
      await expect(readFile(catalog, 'utf8')).resolves.toBe(previous);
      await expect(readdir(directory)).resolves.toStrictEqual(['messages.json']);
    });
  });
});

describe('development rebuilds', () => {
  it.each([
    { port: '', expected: '3303', base: '' },
    { port: '0x1234', expected: '3303', base: '' },
    { port: '44339', expected: '44339', base: '' },
    { port: '44340', expected: '44340', base: '/trakt-extension/' },
  ])('uses the manifest origin with PORT="$port" for each view across rebuilds (#249)', async ({ port, expected, base }) => {
    expect.assertions(5);
    const options = { mode: 'development', port, base };
    const origin = `http://localhost:${expected}`;
    const server = origin + (base || '/');
    await withExtension(async root => {
      await prepare(root, options);
      await writeFile(path.join(root, 'package.json'), JSON.stringify({ ...manifest, version: '1.36.55' }));
      await prepare(root, options);
      await checkLinks(root);
      const extension = await readFile(path.join(root, 'dist/manifest.json'), 'utf8');
      expect(JSON.parse(extension)).toMatchObject({ version: '1.36.55' });
      expect(extension).toContain(`script-src 'self' ${origin}`);
      const scripts = await viewScripts(root);
      expect(scripts).toStrictEqual(views.map(view => [`${server}@vite/client`, `${server}views/${view}/main.ts`]));
    });
  });
});

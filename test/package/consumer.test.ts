import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

import manifest from '../../package.json';

const run = promisify(execFile);

async function checkTypes(cwd: string, types: string[]) {
  const args = ['--strict', '--noEmit', '--target', 'es2022', 'consumer.mts', ...types];
  try {
    await run('tsc', [...args, '--module', 'ESNext', '--moduleResolution', 'Bundler'], { cwd });
    await run('tsc', [...args, '--module', 'NodeNext', '--moduleResolution', 'NodeNext'], { cwd });
  } catch (error) {
    // TypeScript prints diagnostics on stdout, which execFile excludes from the error message.
    if (error instanceof Error && 'stdout' in error && typeof error.stdout === 'string' && error.stdout) {
      throw new Error(error.stdout, { cause: error });
    }
    throw error;
  }
}

/** Unpack the publication outside the repository so the app's ambient types cannot hide missing declarations. */
async function unpack(cwd: string) {
  const archive = join(cwd, 'library.tgz');
  await run('pnpm', ['pack', '--out', archive]);
  const library = join(cwd, 'node_modules', manifest.name);
  await mkdir(library, { recursive: true });
  await run('tar', ['-xzf', archive, '--strip-components=1', '-C', library]);
  const packed: unknown = JSON.parse(await readFile(join(library, 'package.json'), 'utf8'));
  return packed;
}

describe('packed Side Trakt library', () => {
  it('loads the library and checks public types with and without Chrome declarations (#245)', async () => {
    expect.assertions(2);
    const cwd = await mkdtemp(join(tmpdir(), 'trakt-consumer-'));
    try {
      const packed = await unpack(cwd);
      expect(packed).toMatchObject({ name: manifest.name, version: manifest.version, dependencies: { vue: manifest.dependencies.vue } });
      expect([undefined, `refs/tags/v${manifest.version}`]).toContain(process.env.RELEASE_REF);

      // Link only the locked packages needed for each consumer to avoid installing the app's development dependencies.
      await copyFile('test/package/consumer.mts', join(cwd, 'consumer.mts'));
      await symlink(resolve('node_modules/vue'), join(cwd, 'node_modules/vue'), 'junction');
      await checkTypes(cwd, []);
      await run(process.execPath, ['consumer.mts'], { cwd });

      await mkdir(join(cwd, 'node_modules/@types'));
      await symlink(resolve('node_modules/@types/chrome'), join(cwd, 'node_modules/@types/chrome'), 'junction');
      await checkTypes(cwd, ['--types', 'chrome']);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }, 30_000);
});

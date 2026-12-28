import { copyFile, mkdir, readdir, readFile, symlink } from 'node:fs/promises';
import path from 'node:path';
import { env } from 'node:process';

import { describe, expect, it } from 'vitest';

import manifest from '../../package.json';
import { run, withWorkspace } from '../command';

/** Compile the public entry against the two supported resolver modes. */
async function checkTypes(cwd: string, types: string[]): Promise<void> {
  const args = ['--strict', '--noEmit', '--verbatimModuleSyntax', '--target', 'es2022', 'consumer.mts', ...types];

  /** Select the compiler explicitly because both packages install a binary named tsc. */
  const checkCompiler = async (name: 'typescript' | 'typescript-native'): Promise<void> => {
    const compiler = path.resolve('node_modules', name, 'bin/tsc');
    await run(process.execPath, [compiler, ...args, '--module', 'ESNext', '--moduleResolution', 'Bundler'], { cwd });
    await run(process.execPath, [compiler, ...args, '--module', 'NodeNext', '--moduleResolution', 'NodeNext'], { cwd });
  };
  try {
    await checkCompiler('typescript');
    await checkCompiler('typescript-native');
  } catch (error) {
    // TypeScript prints diagnostics on stdout, which execFile excludes from the error message.
    if (error instanceof Error && 'stdout' in error && typeof error.stdout === 'string' && error.stdout) {
      throw new Error(error.stdout, { cause: error });
    }
    throw error;
  }
}

/** Unpack the publication outside the repository so the app's ambient types cannot hide missing declarations. */
async function unpack(cwd: string): Promise<unknown> {
  const archive = path.join(cwd, 'library.tgz');
  await run('pnpm', ['pack', '--out', archive]);
  const library = path.join(cwd, 'node_modules', manifest.name);
  await mkdir(library, { recursive: true });
  await run('tar', ['-xzf', archive, '--strip-components=1', '-C', library]);
  const packed: unknown = JSON.parse(await readFile(path.join(library, 'package.json'), 'utf8'));
  return packed;
}

/** Run the consumer before adding ambient Chrome declarations, then compile it again with them. */
async function checkConsumer(cwd: string): Promise<void> {
  // Link only the locked packages needed for each consumer to avoid installing the app's development dependencies.
  await copyFile('test/package/consumer.mts', path.join(cwd, 'consumer.mts'));
  await symlink(path.resolve('node_modules/vue'), path.join(cwd, 'node_modules/vue'), 'junction');
  await checkTypes(cwd, []);
  await run(process.execPath, ['consumer.mts'], { cwd });

  await mkdir(path.join(cwd, 'node_modules/@types'));
  await symlink(path.resolve('node_modules/@types/chrome'), path.join(cwd, 'node_modules/@types/chrome'), 'junction');
  await checkTypes(cwd, ['--types', 'chrome']);
}

describe('packed Side Trakt library', () => {
  it('loads the library and checks public types with and without Chrome declarations (#245)', async () => {
    expect.assertions(4);
    await withWorkspace('trakt-consumer-', async cwd => {
      const packed = await unpack(cwd);
      expect(packed).toMatchObject({ name: manifest.name, version: manifest.version });
      expect(packed).toHaveProperty('dependencies', { vue: manifest.dependencies.vue });
      expect([undefined, `refs/tags/v${manifest.version}`]).toContain(env.RELEASE_REF);
      const files = await readdir(path.join(cwd, 'node_modules', manifest.name, 'dist/lib'), { recursive: true });
      expect(files.toSorted()).toStrictEqual(['index.d.ts', 'index.js', 'web', path.join('web', 'define-component.d.ts')]);

      await checkConsumer(cwd);
    });
  }, 30_000);
});

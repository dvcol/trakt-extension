import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { env } from 'node:process';

import { describe, expect, it } from 'vitest';

import { run, withWorkspace } from '../command';

const tag = 'v1.2.3';
const archive = 'trakt-extension.zip';
const releaseSource = path.resolve('.github/scripts/release-source.sh');
const attachExtension = path.resolve('.github/scripts/attach-extension.sh');
const publishLibrary = path.resolve('.github/scripts/publish-library.sh');
const calls = 'create\nupload\ndelete repos/fixture/repository/releases/assets/42\nupload\n';

// A failed upload leaves the same empty starter asset as a GitHub 502 response.
const gitHub = `
  case "$1 $2" in
    "release view") test -f release ;;
    "release create") echo create >> calls; touch release ;;
    "api repos/fixture/repository/releases/tags/v1.2.3")
      if [[ -f asset ]]; then cat asset; else echo '{"assets":[]}'; fi ;;
    "api --method")
      test "$3" = DELETE
      echo "delete $4" >> calls
      echo '{"assets":[]}' > asset ;;
    "release upload")
      echo upload >> calls
      if [[ ! -f asset ]]; then
        echo '{"assets":[{"id":42,"name":"trakt-extension.zip","state":"starter","size":0}]}' > asset
        exit 1
      fi
      digest=$(sha256sum "$4" | cut -d' ' -f1)
      printf '{"assets":[{"name":"trakt-extension.zip","state":"uploaded","digest":"sha256:%s"}]}' "$digest" > asset ;;
    *) exit 2 ;;
  esac`;

interface Commands {
  git: (...args: string[]) => Promise<string>;
  bash: (...args: string[]) => Promise<string>;
  stub: (command: string, script: string) => Promise<void>;
}

/** Isolate real Git objects and CLI stand-ins from the user's repository and credentials. */
function commands(cwd: string): Commands {
  const options = { cwd, env: { HOME: cwd, PATH: `${cwd}:${env.PATH}`, GIT_CONFIG_NOSYSTEM: '1', GITHUB_REPOSITORY: 'fixture/repository' } };
  return {
    git: async (...args): Promise<string> => {
      const { stdout } = await run('git', ['-c', 'user.name=Release fixture', '-c', 'user.email=release@example.invalid', ...args], options);
      return stdout.trim();
    },
    bash: async (...args): Promise<string> => {
      const { stdout } = await run('bash', args, options);
      return stdout.trim();
    },
    stub: async (command, script): Promise<void> => writeFile(path.join(cwd, command), `#!/bin/bash\nset -eu\n${script}\n`, { mode: 0o755 }),
  };
}

/** Exercise ref resolution against real annotated and lightweight tags. */
async function releaseHistory(cwd: string): Promise<Commands> {
  const fixture = commands(cwd);
  const { git } = fixture;
  await git('init', '--initial-branch=main');
  await mkdir(path.join(cwd, '.github/scripts'), { recursive: true });
  await copyFile(releaseSource, path.join(cwd, '.github/scripts/release-source.sh'));
  await writeFile(path.join(cwd, 'package.json'), '{"name":"@dvcol/trakt-extension","version":"1.2.3"}');
  await git('add', 'package.json', '.github');
  await git('commit', '-m', 'release');
  await git('tag', '-a', tag, '-m', tag);
  return fixture;
}

describe('release source (#219)', () => {
  it('resolves an older release after main advances and rejects a checkout of the new tip', async () => {
    expect.assertions(4);
    await withWorkspace('release-source-', async cwd => {
      const { git, bash } = await releaseHistory(cwd);
      const commit = await git('rev-parse', 'HEAD');
      await git('commit', '--allow-empty', '-m', 'next change');
      const tip = await git('rev-parse', 'HEAD');
      await expect(bash(releaseSource, tag)).resolves.toBe(commit);
      await expect(bash(releaseSource, tag, commit)).rejects.toMatchObject({ code: 1 });
      await git('checkout', '--detach', commit);
      await expect(bash(releaseSource, tag, tip)).rejects.toMatchObject({ code: 1 });
      await expect(bash(releaseSource, tag, commit)).resolves.toBe(commit);
    });
  });

  it('rejects a lightweight tag, a mismatched package version and a revision expression', async () => {
    expect.assertions(3);
    await withWorkspace('release-ref-', async cwd => {
      const { git, bash } = await releaseHistory(cwd);
      await git('tag', '-a', 'v1.2.4', '-m', 'wrong version');
      await expect(bash(releaseSource, 'v1.2.4')).rejects.toMatchObject({ code: 1 });
      await expect(bash(releaseSource, `${tag}^{}`)).rejects.toThrow('Expected a stable');
      await git('tag', '-d', tag);
      await git('tag', tag);
      await expect(bash(releaseSource, tag)).rejects.toMatchObject({ code: 1 });
    });
  });
});

describe('same-tag delivery (#219)', () => {
  it('resumes an interrupted ZIP upload and refuses to replace an existing asset', async () => {
    expect.assertions(4);
    await withWorkspace('release-asset-', async cwd => {
      const { bash, stub } = commands(cwd);
      await writeFile(path.join(cwd, archive), 'first');
      await stub('gh', gitHub);
      await expect(bash(attachExtension, tag, cwd)).rejects.toMatchObject({ code: 1 });
      await bash(attachExtension, tag, cwd);
      await bash(attachExtension, tag, cwd);
      await expect(readFile(path.join(cwd, 'calls'), 'utf8')).resolves.toBe(calls);
      await writeFile(path.join(cwd, archive), 'second');
      await expect(bash(attachExtension, tag, cwd)).rejects.toThrow('Existing release ZIP');
      await expect(readFile(path.join(cwd, 'calls'), 'utf8')).resolves.toBe(calls);
    });
  });

  it('publishes once after a 404 and skips an identical package on retry', async () => {
    expect.assertions(1);
    await withWorkspace('release-npm-', async cwd => {
      const { bash, stub } = commands(cwd);
      const packed = path.join(cwd, 'library.tgz');
      const integrity = createHash('sha512').update('library').digest('base64');
      await writeFile(packed, 'library');
      await stub('npm', 'echo "$1 $2" >> calls');
      await stub('curl', 'echo 404');
      await bash(publishLibrary, tag, packed);
      await stub('curl', `echo '{"dist":{"integrity":"sha512-${integrity}"}}' > "$4"; echo 200`);
      await bash(publishLibrary, tag, packed);
      await expect(readFile(path.join(cwd, 'calls'), 'utf8')).resolves.toBe(`publish ${packed}\n`);
    });
  });

  it('rejects mismatched npm bytes and failed registry lookups', async () => {
    expect.assertions(3);
    await withWorkspace('release-npm-', async cwd => {
      const { bash, stub } = commands(cwd);
      const packed = path.join(cwd, 'library.tgz');
      await writeFile(packed, 'mismatch');
      await stub('npm', 'echo unexpected > calls');
      await stub('curl', `echo '{"dist":{"integrity":"sha512-unexpected"}}' > "$4"; echo 200`);
      await expect(bash(publishLibrary, tag, packed)).rejects.toThrow('Existing npm package');
      await stub('curl', 'echo 503');
      await expect(bash(publishLibrary, tag, packed)).rejects.toThrow('Unexpected registry status 503');
      await expect(readFile(path.join(cwd, 'calls'))).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });
});

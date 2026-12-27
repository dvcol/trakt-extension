import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

// oxlint-disable-next-line typescript/strict-void-return -- Node supplies a custom promise implementation for execFile, which also returns a child.
const run = promisify(execFile);

/** Keep child processes outside the project so they see only dependencies provided by the test. */
async function withWorkspace(prefix: string, check: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  try {
    await check(root);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

export { run, withWorkspace };

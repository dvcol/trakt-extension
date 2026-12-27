import { styleText } from 'node:util';

import { mergeJson } from '@dvcol/web-extension-utils/node/file';
import fs from 'fs-extra';

import { extensionIcon, manifest } from './manifest';
import { base, isDev, port, resolveParent } from './utils';

const entry = '<script type="module" src="./main.ts"></script>';

/** Point the unpacked extension at the same local origin allowed by its development manifest. */
async function prepareView(view: string, server: string) {
  const relativePath = `views/${view}/index.html`;
  const html = await fs.readFile(resolveParent('src', relativePath), 'utf8');
  if (!html.includes(entry)) throw new Error(`Missing module entry in ${relativePath}`);
  const scripts = `<script type="module" src="${server}/@vite/client"></script>
    <script type="module" src="${server}/views/${view}/main.ts"></script>`;
  await fs.outputFile(resolveParent('dist', relativePath), html.replace(entry, scripts));
}

/** A successful JSON merge alone does not guarantee a usable Chrome locale. */
function validateMessages(catalog: unknown) {
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog) || !Object.keys(catalog).length) {
    throw new Error('Empty or invalid English locale');
  }
  Object.entries(catalog).forEach(([key, value]: [string, unknown]) => {
    if (!value || typeof value !== 'object' || !('message' in value) || typeof value.message !== 'string') {
      throw new Error(`Invalid English message for ${key}`);
    }
  });
}

/** Publish only a complete catalog so failed watch runs leave the last valid translations available. */
async function prepareMessages() {
  const destination = resolveParent('dist/_locales/en/messages.json');
  const output = `${destination}.${process.pid}.tmp`;
  try {
    const { merged } = await mergeJson({ cwd: resolveParent(), pattern: 'src/i18n/en/**/*.json', output });
    validateMessages(merged);
    await fs.rename(output, destination);
  } finally {
    await fs.rm(output, { force: true });
  }
}

const icons = resolveParent('icons');
const outputIcons = resolveParent('dist/icons');

const icon = await fs.stat(resolveParent(extensionIcon));
if (!icon.isFile() || !icon.size) throw new Error(`Invalid extension icon: ${extensionIcon}`);
await prepareMessages();
await fs.outputJson(resolveParent('dist/manifest.json'), manifest, { spaces: 2 });

if (isDev) {
  await fs.ensureSymlink(icons, outputIcons, 'junction');
  await fs.ensureSymlink(resolveParent('src/assets'), resolveParent('dist/assets'), 'junction');
  const origin = `http://localhost:${port}`;
  const path = new URL(base, origin).pathname.replace(/\/$/, '');
  await Promise.all(['options', 'popup', 'panel'].map(view => prepareView(view, origin + path)));
} else {
  await fs.copy(icons, outputIcons);
}

console.info(styleText('cyan', '📦 [extension]'), 'Prepared extension files in', resolveParent('dist'));

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { JSDOM } from 'jsdom';
import ts from 'typescript';

const assetReference = /^\.\.\/(?:assets|styles)\//u;
const origin = 'https://extension.invalid/';

interface View {
  scripts: { type: string; source: string }[];
  resources: string[];
}

interface Bundle {
  directory: string;
  files: Set<string>;
  views: Map<string, View>;
}

/** Include Vite's asset URLs and CSS preload lists alongside static and lazy module imports. */
function collectReferences(module: ts.SourceFile, reachable: Set<string>): void {
  const parent = path.posix.dirname(module.fileName);
  const visit = (node: ts.Node): void => {
    let target: ts.Expression | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) target = node.moduleSpecifier;
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) [target] = node.arguments;
    if (target && ts.isStringLiteral(target)) reachable.add(path.posix.join(parent, target.text));
    if (ts.isStringLiteral(node) && assetReference.test(node.text)) reachable.add(path.posix.join(parent, node.text));
    ts.forEachChild(node, visit);
  };
  visit(module);
}

/** Keep external URLs intact so the file check flags references outside the extension. */
function localPath(url: string): string {
  return url.startsWith(origin) ? new URL(url).pathname.slice(1) : url;
}

/** Resolve relative paths using the packaged page as the base URL. */
async function readView(directory: string, view: string): Promise<View> {
  const file = `views/${view}/index.html`;
  const html = await readFile(path.join(directory, file), 'utf8');
  const { window } = new JSDOM(html, { url: new URL(file, origin).href });
  try {
    const { document } = window;
    const scripts = [...document.scripts].map(script => ({ type: script.type, source: localPath(script.src) }));
    const links = [...document.querySelectorAll<HTMLLinkElement>('link[rel="modulepreload"], link[rel="stylesheet"]')];
    const resources = [file, ...scripts.map(script => script.source), ...links.map(link => localPath(link.href))];
    return { scripts, resources };
  } finally {
    window.close();
  }
}

interface Inventory {
  missing: string[];
  unexpected: string[];
}

/** Follow the worker and view imports. The Set iterator includes newly discovered files exactly once. */
async function inventory({ directory, files, views }: Bundle, fixedFiles: Set<string>): Promise<Inventory> {
  const pages = [...views.values()].flatMap(view => view.resources);
  const reachable = new Set([...fixedFiles, ...pages]);
  // Array.fromAsync reads one module at a time, keeping source files and syntax trees out of memory between reads.
  const resources = await Array.fromAsync(reachable, async file => {
    if (files.has(file) && file.endsWith('.js')) {
      const source = await readFile(path.join(directory, file), 'utf8');
      collectReferences(ts.createSourceFile(file, source, ts.ScriptTarget.Latest), reachable);
    }
    return file;
  });
  return { missing: resources.filter(file => !files.has(file)), unexpected: [...files.difference(reachable)] };
}

export { inventory, readView };
export type { Bundle };

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// `core` performs no I/O. An allow-list over the syntax tree, so comments and
// strings never match and a new module or global is refused by default.
const SRC = new URL('../src', import.meta.url).pathname;
const ALLOWED_PACKAGES = new Set(['zod']);
const FORBIDDEN_GLOBALS = new Set([
  'fetch',
  'crypto',
  'process',
  'globalThis',
  'setTimeout',
  'setInterval',
  'performance',
  'navigator',
  'WebSocket',
]);

function allFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    return statSync(full).isDirectory() ? allFiles(full) : [full];
  });
}

// `Date` may only build a given instant or reach a static other than `now`;
// every other use (`Date()`, `new Date`, `Date.now`, `const { now } = Date`,
// an alias) can read the clock.
function readsClock(date: ts.Identifier): boolean {
  const parent = date.parent;
  if (ts.isTypeReferenceNode(parent)) return false;
  if (ts.isNewExpression(parent) && parent.expression === date) return !parent.arguments?.length;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === date) return parent.name.text === 'now';
  return true;
}

function violations(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const report = (node: ts.Node, what: string) => {
    const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    found.push(`${relative(SRC, file)}:${line} ${what}`);
  };
  const checkSpecifier = (node: ts.Node | undefined) => {
    if (!node || !ts.isStringLiteralLike(node)) return report(node ?? source, 'non-literal module specifier');
    const spec = node.text;
    if (!spec.startsWith('./') && !spec.startsWith('../') && !ALLOWED_PACKAGES.has(spec)) report(node, `imports ${spec}`);
  };

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier)) {
      checkSpecifier(node.moduleSpecifier);
    } else if (ts.isExternalModuleReference(node)) {
      checkSpecifier(node.expression);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')) {
        checkSpecifier(node.arguments[0]);
      }
    } else if (ts.isIdentifier(node) && node.text === 'Date') {
      if (readsClock(node)) report(node.parent, `clock: ${node.parent.getText(source)}`);
    } else if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
      report(node, 'import.meta');
    } else if (ts.isIdentifier(node) && FORBIDDEN_GLOBALS.has(node.text)) {
      report(node, node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe('core purity [story:P1]', () => {
  const files = allFiles(SRC);

  it('has source files to check', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it('C1071 - #136 core imports only relative paths and zod, and reaches no I/O global or clock', () => {
    expect(files.flatMap(violations)).toEqual([]);
  });
});

describe('core reads no meaning out of text (#89)', () => {
  it('C963 - #89 core no longer reads meaning out of text: the conflicts module and its exports are gone', async () => {
    const core: Record<string, unknown> = await import('@graphlog/core');
    for (const name of ['conservativeValue', 'readQuantity', 'mentions', 'normalizeForConflict']) {
      expect(name in core, name).toBe(false);
    }
    expect(existsSync(new URL('../src/document/conflicts.ts', import.meta.url).pathname)).toBe(false);
  });
});

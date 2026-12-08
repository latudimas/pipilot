import { parse } from '@babel/parser';
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const config: unknown = JSON.parse(readFileSync(join(root, 'tsconfig.json'), 'utf8'));
const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item: unknown) => typeof item === 'string');
if (!config || typeof config !== 'object' || !('include' in config) || !isStringArray(config.include)) {
  throw new Error('Expected source patterns in tsconfig.json include');
}
const files = globSync(config.include, { cwd: root, exclude: ['**/node_modules/**'] }).sort();
if (!files.length) throw new Error('No TypeScript sources found for the explicit-any check');

// TypeScript 7 does not expose the old compiler API at its package root.
// Inspect TypeScript syntax rather than matching strings, comments, or identifiers.
for (const file of files) {
  const source = readFileSync(join(root, file), 'utf8');
  const ast = parse(source, { sourceType: 'module', plugins: ['typescript'] });
  function check(node: unknown): void {
    if (Array.isArray(node)) {
      const children: unknown[] = node;
      children.forEach(check);
    } else if (node && typeof node === 'object' && 'type' in node) {
      if (node.type === 'TSAnyKeyword') {
        const offset = 'start' in node && typeof node.start === 'number' ? node.start : 0;
        const lines = source.slice(0, offset).split(/\r\n|[\r\n\u2028\u2029]/);
        console.error(`${file}:${lines.length}:${lines[lines.length - 1].length + 1}: explicit any is not allowed`);
        process.exitCode = 1;
      }
      const children: unknown[] = Object.values(node);
      children.forEach(check);
    }
  }
  check(ast);
}

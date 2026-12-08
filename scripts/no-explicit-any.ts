import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SyntaxKind, type Node } from 'typescript/unstable/ast';
import { API } from 'typescript/unstable/sync';

// TypeScript 7.0.2 exposes its syntax tree through the version-pinned native API.
const cwd = fileURLToPath(new URL('../', import.meta.url));
const config = join(cwd, 'tsconfig.json');
const api = new API({ cwd });
try {
  const project = api.updateSnapshot({ openProjects: [config] }).getProject(config);
  if (!project?.rootFiles.length) throw new Error('No TypeScript sources found for the explicit-any check');

  for (const file of project.rootFiles) {
    const source = project.program.getSourceFile(file);
    if (!source) throw new Error(`Could not load source file: ${file}`);
    const visit = (node: Node): void => {
      if (node.kind === SyntaxKind.AnyKeyword) {
        const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
        console.error(`${relative(cwd, file)}:${line + 1}:${character + 1}: explicit any is not allowed`);
        process.exitCode = 1;
      }
      node.forEachChild(visit);
    };
    visit(source);
  }
} finally {
  api.close();
}

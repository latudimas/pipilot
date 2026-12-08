import ts from 'typescript';

const config = ts.getParsedCommandLineOfConfigFile('tsconfig.json', {}, {
  ...ts.sys,
  onUnRecoverableConfigFileDiagnostic(diagnostic) {
    throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
  },
});
if (!config) throw new Error('Could not load tsconfig.json');

for (const file of config.fileNames) {
  const text = ts.sys.readFile(file);
  if (text === undefined) throw new Error(`Could not read ${file}`);
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  function check(node: ts.Node): void {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
      console.error(`${file}:${line + 1}:${character + 1}: explicit any is not allowed`);
      process.exitCode = 1;
    }
    ts.forEachChild(node, check);
  }
  check(source);
}

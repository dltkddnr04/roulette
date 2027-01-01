// A reproducible source-level comparison for the shipped TypeScript graph.
// Count each body independently. A callback's decisions belong to the callback.
const { readdirSync, readFileSync } = require('node:fs');
const { join, relative } = require('node:path');
const { parseArgs } = require('node:util');
const ts = require('typescript');

const { values } = parseArgs({
  options: {
    root: { type: 'string', default: '.' },
    json: { type: 'boolean' },
    limit: { type: 'string', default: '20' },
    max: { type: 'string' },
  },
});

const maximum = values.max === undefined ? undefined : Number(values.max);
if (maximum !== undefined && (!Number.isSafeInteger(maximum) || maximum < 1)) {
  throw new Error('--max must be a positive integer');
}

const branches = new Set([
  ts.SyntaxKind.IfStatement,
  ts.SyntaxKind.ConditionalExpression,
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.CatchClause,
  ts.SyntaxKind.CaseClause,
]);
const logical = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

function* files(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* files(path);
    else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) yield path;
  }
}

function functionName(node, source) {
  if (node.name) return node.name.getText(source);
  if (ts.isConstructorDeclaration(node)) return 'constructor';
  if (node.parent.name) return node.parent.name.getText(source);
  return '(anonymous)';
}

const methods = [];
const modules = [];
const lineCount = (text) => text.split('\n').length - Number(text.endsWith('\n'));
for (const path of files(join(values.root, 'src'))) {
  const file = relative(values.root, path).replaceAll('\\', '/');
  const contents = readFileSync(path, 'utf8');
  const source = ts.createSourceFile(file, contents, ts.ScriptTarget.Latest, true);
  modules.push({ file, lines: lineCount(contents) });
  const visit = (node, owner) => {
    let current = owner;
    if (ts.isFunctionLike(node) && node.body) {
      const name = functionName(node, source);
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      current = { file, name, line, lines: lineCount(node.getText(source)), complexity: 1 };
      methods.push(current);
    }
    if (current && (branches.has(node.kind) || (ts.isBinaryExpression(node) && logical.has(node.operatorToken.kind)))) {
      current.complexity++;
    }
    ts.forEachChild(node, (child) => visit(child, current));
  };
  visit(source, undefined);
}
methods.sort((a, b) => b.complexity - a.complexity || b.lines - a.lines);
modules.sort((a, b) => b.lines - a.lines);
const summary = {
  modules: modules.length,
  lines: modules.reduce((sum, mod) => sum + mod.lines, 0),
  functions: methods.length,
  max: methods[0]?.complexity ?? 0,
  over30: methods.filter((m) => m.complexity > 30).length,
  over50: methods.filter((m) => m.complexity > 50).length,
  branches: methods.reduce((sum, m) => sum + m.complexity - 1, 0),
};
if (values.json) console.log(JSON.stringify({ summary, modules, methods }, null, 2));
else {
  console.table([summary]);
  console.table(methods.slice(0, Number(values.limit)));
}

if (maximum !== undefined && summary.max > maximum) {
  for (const method of methods) {
    if (method.complexity <= maximum) break;
    console.error(
      `${method.file}:${method.line} ${method.name} has complexity ${method.complexity} (limit ${maximum})`
    );
  }
  process.exitCode = 1;
}

import { createHash } from 'node:crypto';
import ts from 'typescript';

export interface DeterministicRepairInput {
  rule: string;
  path: string;
  source: string;
  originalSha256: string;
  /** One-based line on which the reported if statement starts. */
  line: number;
}

export interface DeterministicPatch {
  path: string;
  originalSha256: string;
  replacement: string;
}

/**
 * Propose, but never apply, a narrowly scoped S3923 patch. The caller must
 * independently authorize the path, source digest and finding location, and
 * run the normal snapshot, diff and functional verification gates.
 *
 * Only an if/else with two blocks each containing the same string-literal
 * return is handled. Evaluating the original condition is essential even
 * though its truth value does not affect the result.
 */
export function proposeDeterministicRepair(input: DeterministicRepairInput): DeterministicPatch {
  const { rule, path, source, originalSha256, line } = input;
  if (rule !== 'typescript:S3923' || typeof path !== 'string' ||
      !/^src\/[A-Za-z0-9_./-]+\.ts$/.test(path) || path.endsWith('.d.ts') ||
      path.split('/').some(part => !part || part === '.' || part === '..') ||
      Buffer.byteLength(path, 'utf8') > 4096 || typeof source !== 'string' ||
      Buffer.byteLength(source, 'utf8') > 1024 * 1024 || source.includes('\0') ||
      Buffer.from(source, 'utf8').toString('utf8') !== source ||
      !/^[a-f0-9]{64}$/.test(originalSha256) ||
      createHash('sha256').update(source, 'utf8').digest('hex') !== originalSha256 ||
      !Number.isSafeInteger(line) || line < 1) throw new Error('Invalid repair input');

  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  if ((file as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics.length) {
    throw new Error('Invalid TypeScript source');
  }
  const matches: ts.IfStatement[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIfStatement(node) && file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 === line) matches.push(node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  if (matches.length !== 1) throw new Error('Ambiguous or missing if statement');
  const node = matches[0];
  if (!ts.isBlock(node.thenStatement) || !node.elseStatement || !ts.isBlock(node.elseStatement) ||
      node.thenStatement.statements.length !== 1 || node.elseStatement.statements.length !== 1) {
    throw new Error('Unsupported branches');
  }
  const left = node.thenStatement.statements[0];
  const right = node.elseStatement.statements[0];
  if (!ts.isReturnStatement(left) || !left.expression || !ts.isStringLiteral(left.expression) ||
      !ts.isReturnStatement(right) || !right.expression || !ts.isStringLiteral(right.expression) ||
      left.expression.getText(file) !== right.expression.getText(file)) throw new Error('Unsupported return values');

  // Do not silently drop comments/directives in the portions being replaced.
  // Comments within the condition survive because its exact text is copied.
  const start = node.getStart(file), end = node.getEnd();
  const conditionStart = node.expression.getStart(file), conditionEnd = node.expression.getEnd();
  for (const fragment of [source.slice(start, conditionStart), source.slice(conditionEnd, end)]) {
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, fragment);
    for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
      if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) {
        throw new Error('Comments outside condition are unsupported');
      }
    }
  }
  const condition = source.slice(conditionStart, conditionEnd);
  const replacement = source.slice(0, start) + `{ void (${condition}); return ${left.expression.getText(file)}; }` + source.slice(end);
  if (Buffer.byteLength(replacement, 'utf8') > 1024 * 1024) throw new Error('Replacement too large');
  return { path, originalSha256, replacement };
}

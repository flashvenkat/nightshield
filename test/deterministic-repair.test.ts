import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import { proposeDeterministicRepair } from '../src/deterministic-repair.js';
import { Snapshot } from '../src/snapshot.js';
import { applyStructuredPatch } from '../src/structured-patch.js';

const hash = (source: string) => createHash('sha256').update(source).digest('hex');
const input = (source: string, line = 2) => ({ rule: 'typescript:S3923', path: 'src/status.ts', source, originalSha256: hash(source), line });
const source = `export function statusLabel(completed: boolean): string {
  if (completed) {
    return 'Ready for review';
  } else {
    return 'Ready for review';
  }
}\n`;

function execute(text: string, condition: () => unknown): unknown {
  const js = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const exports = {} as { f: (condition: () => unknown) => unknown };
  runInNewContext(js, { exports });
  return exports.f(condition);
}

describe('deterministic S3923 repair', () => {
  it('emits the existing structured patch bound to source and path, consumable by the snapshot gate', () => {
    const patch = proposeDeterministicRepair(input(source));
    expect(patch).toEqual({ path: 'src/status.ts', originalSha256: hash(source), replacement: source.replace(
      "if (completed) {\n    return 'Ready for review';\n  } else {\n    return 'Ready for review';\n  }",
      "{ void (completed); return 'Ready for review'; }") });
    const base = Snapshot.fromUntrustedFiles([{ path: 'src/status.ts', executable: false, content: Buffer.from(source) }]);
    const result = applyStructuredPatch(base, base.digest, patch.path, patch);
    expect(Buffer.from(result.files()[0].content).toString()).toBe(patch.replacement);
    expect(Buffer.from(base.files()[0].content).toString()).toBe(source);
  });

  it('preserves evaluation, side effects, truthy and falsy results, and thrown exceptions', () => {
    const before = `export function f(condition: () => unknown) {\n if (condition()) { return 'same'; } else { return 'same'; }\n}`;
    const after = proposeDeterministicRepair(input(before)).replacement;
    for (const value of [false, true, 0, 1, null, {}, Symbol('x')]) {
      const calls: string[] = [];
      expect(execute(before, () => { calls.push('before'); return value; })).toBe('same');
      expect(execute(after, () => { calls.push('after'); return value; })).toBe('same');
      expect(calls).toEqual(['before', 'after']);
    }
    for (const text of [before, after]) expect(() => execute(text, () => { throw new Error('condition failed'); })).toThrow('condition failed');
  });

  it('preserves comments within the condition and rejects discarded comments', () => {
    const inside = `function f(x: boolean) {\n if (/* keep */ x) { return 'x'; } else { return 'x'; }\n}`;
    // Leading trivia on the expression is outside its AST span, so it is rejected.
    expect(() => proposeDeterministicRepair(input(inside))).toThrow('Comments');
    const embedded = `function f(x: boolean) {\n if (x /* keep */ && x) { return 'x'; } else { return 'x'; }\n}`;
    expect(proposeDeterministicRepair(input(embedded)).replacement).toContain('x /* keep */ && x');
    for (const comment of ['// keep\n', '/* keep */']) {
      const text = `function f(x: boolean) {\n if (x) { ${comment} return 'x'; } else { return 'x'; }\n}`;
      expect(() => proposeDeterministicRepair(input(text))).toThrow('Comments');
    }
  });

  it('rejects different or effectful returns, non-block branches, malformed and ambiguous input', () => {
    const cases = [
      "if (x) { return 'a'; } else { return 'b'; }",
      "if (x) { return foo(); } else { return foo(); }",
      "if (x) { log(); return 'a'; } else { log(); return 'a'; }",
      "if (x) return 'a'; else return 'a';",
      "if (x) { return 'a'; }",
      "if (x) { return 'a'; } else { return 'a'; } if (x) { return 'b'; } else { return 'b'; }",
      "if (x) { return 'a'; } else { return 'a'; ",
    ];
    for (const statement of cases) {
      const text = `function f(x: boolean) {\n ${statement}\n}`;
      expect(() => proposeDeterministicRepair(input(text))).toThrow();
    }
  });

  it('requires the exact supported rule, safe path, source hash and matching line', () => {
    const good = input(source);
    for (const change of [
      { rule: 'typescript:S3516' }, { path: '../src/a.ts' }, { path: 'src/../a.ts' },
      { path: 'src/a.d.ts' }, { originalSha256: '0'.repeat(64) }, { line: 1 }, { line: 0 },
      { source: source + '\0' }, { source: '\ud800' },
    ]) expect(() => proposeDeterministicRepair({ ...good, ...change })).toThrow();
  });
});

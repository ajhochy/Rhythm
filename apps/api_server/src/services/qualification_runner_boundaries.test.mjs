import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

// Read configuration syntax only. Never import a paid test, the API bootstrap,
// Vite, or the packaged authority (which intentionally executes signed tools).
const root = new URL('../../../../', import.meta.url);
function source(relativePath) {
  return ts.createSourceFile(relativePath, readFileSync(new URL(relativePath, root), 'utf8'),
    ts.ScriptTarget.Latest, true);
}

function initializer(relativePath, name) {
  const ast = source(relativePath);
  const declaration = ast.statements.filter(ts.isVariableStatement)
    .flatMap((statement) => [...statement.declarationList.declarations])
    .find((entry) => ts.isIdentifier(entry.name) && entry.name.text === name);
  assert.ok(declaration?.initializer, `${relativePath} must declare ${name}`);
  return declaration.initializer;
}

for (const [relativePath, name] of [
  ['apps/web/tests/packaged/packaged-ai-private-org-evaluation-journey.spec.ts', 'journeyTokenLimit'],
  ['apps/api_server/src/services/__tests__/org_evaluation_routed.live.test.ts', 'RUN_TOKEN_CAP'],
  ['apps/api_server/src/services/__tests__/org_evaluation_managed_engine.live.test.ts', 'RUN_TOKEN_CAP'],
]) {
  test(`${name} in ${relativePath} retains the authorized 100k whole-run cap`, () => {
    // Bug: historical higher-spend constants exceeded this qualification's cap.
    const value = initializer(relativePath, name);
    assert.ok(ts.isNumericLiteral(value), 'cap must remain a reviewable numeric literal');
    assert.equal(Number(value.text), 100_000);
  });
}

test('the packaged live authority detects changes to shared executable source', () => {
  const value = initializer('apps/api_server/src/services/__tests__/org_evaluation_packaged_live_authority.ts', 'productPaths');
  assert.ok(ts.isArrayLiteralExpression(value));
  assert.ok(value.elements.some((entry) => ts.isStringLiteral(entry) && entry.text === 'apps/shared'));
});

test('API Vitest disables environment-file reads before loading test modules', () => {
  const ast = source('apps/api_server/vitest.config.ts');
  const exported = ast.statements.find(ts.isExportAssignment);
  assert.ok(exported && ts.isCallExpression(exported.expression));
  const config = exported.expression.arguments[0];
  assert.ok(config && ts.isObjectLiteralExpression(config));
  const setting = config.properties.find((entry) => ts.isPropertyAssignment(entry)
    && ts.isIdentifier(entry.name) && entry.name.text === 'envFile');
  assert.equal(setting?.initializer.kind, ts.SyntaxKind.FalseKeyword);
});

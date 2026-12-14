const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const requireFrontend = createRequire(path.resolve(__dirname, '../v0-prepfreex-frontend/package.json'));
const React = requireFrontend('react');
const katex = requireFrontend('katex');
requireFrontend('katex/contrib/mhchem');
const source = fs.readFileSync(path.resolve(__dirname, '../v0-prepfreex-frontend/components/prepfreex-app.tsx'), 'utf8');
const component = source.slice(source.indexOf('function MathText('), source.indexOf('function Logo('));
const compiled = requireFrontend('typescript').transpileModule(component + '\nexports.ExplanationCard = ExplanationCard; exports.MathText = MathText;', {
  compilerOptions: { jsx: requireFrontend('typescript').JsxEmit.React },
}).outputText;
const scope = { React, useMemo: React.useMemo, katex, Sparkles: () => null, exports: {} };
require('node:vm').runInNewContext(compiled, scope);
const render = explanation => requireFrontend('react-dom/server').renderToStaticMarkup(React.createElement(scope.exports.ExplanationCard, { explanation }));
const text = input => requireFrontend('react-dom/server').renderToStaticMarkup(React.createElement(scope.exports.MathText, null, input)).replace(/<[^>]*>/g, '');
for (const prose of [
  'materials A and B. A wire of A... of B. Equal tensile',
  'A wire of B. Equal tensile stress is applied.',
  'Compare materials A and B. Both stretch.',
]) assert.equal(text(prose), prose);
assert.equal(text('Statement A. foo B. bar'), 'Statement A. foo\nB. bar');
assert.equal(text('List:\nA. foo B. bar'), 'List:\nA. foo\nB. bar');
assert.equal(text('List: A. foo B. bar C. baz'), 'List:\nA. foo\nB. bar\nC. baz');
assert.equal(text('A. A wire of B. Equal tensile stress.'), 'A. A wire of B. Equal tensile stress.');
const ts = requireFrontend('typescript');
const testStart = source.indexOf('  const testPage = (');
const testSource = ts.createSourceFile('test-page.tsx', source.slice(testStart, source.indexOf("  if (view === 'Test')", testStart)), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const images = [];
function inspect(node) {
  if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(testSource) === 'img') images.push(node);
  ts.forEachChild(node, inspect);
}
inspect(testSource);
assert.equal(images.length, 2);
for (const image of images) {
  const attrs = image.attributes.properties;
  assert.equal(attrs.find(a => a.name?.text === 'loading').initializer.text, 'lazy');
  const handler = attrs.find(a => a.name?.text === 'onError').initializer.expression.getText(testSource);
  const failure = { exports: {} };
  require('node:vm').runInNewContext(ts.transpileModule('exports.fail = ' + handler, {}).outputText, failure);
  const wrapper = { style: {} };
  failure.exports.fail({ currentTarget: { parentElement: wrapper } });
  assert.equal(wrapper.style.display, 'none');
  assert.doesNotThrow(() => failure.exports.fail({ currentTarget: { parentElement: null } }));
  assert.equal(image.parent.openingElement.tagName.getText(testSource), 'div');
  assert.ok(!image.parent.getText(testSource).includes('<MathText>'), 'Hiding an image wrapper must retain option text');
}
for (const proof of [
  String.raw`Photon energy $h\nu=\phi+K$, with $\nu\neq0$.`,
  String.raw`$$\begin{aligned}x&=1\\` + '\n\n' + String.raw`y&=2\end{aligned}$$`,
  String.raw`**1. Principle:** $\mathbf{F}=-m\mathbf{a}$` + '\n\n' + String.raw`**2. Calculation:** $$\frac{1+i}{1-i}=i$$`,
  String.raw`$\ce{CH4 + 2O2 -> CO2 + 2H2O}$`,
  'Prose\\\n\\\\\n' + String.raw`$$\mathbf{F}=m\mathbf{a}$$`,
]) {
  const html = render(proof);
  assert.ok(html.includes('class="katex"'), proof);
  assert.ok(!html.includes('katex-error'), proof);
  assert.ok(!html.includes('\\begin{'), proof);
  assert.ok(!html.includes('JEE Academic Verification'));
  assert.ok(!html.includes('\\\n'));
}
if (process.argv[2]) {
  const rows = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const failures = [];
  for (const row of rows) {
    const html = render(row.solution_text_latex || row.explanation);
    if (html.includes('katex-error') || /\\(?:frac|begin|mathbf|nu)\b/.test(html)) failures.push(row.question_uid);
  }
  console.log(JSON.stringify({ total: rows.length, failures }));
  assert.equal(failures.length, 0);
} else console.log('Assessment review rendering checks passed');

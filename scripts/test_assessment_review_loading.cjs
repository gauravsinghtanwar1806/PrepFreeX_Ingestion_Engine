const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const req = require('node:module').createRequire(path.resolve('v0-prepfreex-frontend/package.json'));
const ts = req('typescript');
const source = fs.readFileSync('v0-prepfreex-frontend/components/prepfreex-app.tsx', 'utf8');
const file = ts.createSourceFile('app.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let submit, effect;
function visit(node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'handleSubmitAssessment') submit = node.initializer;
  if (ts.isCallExpression(node) && node.expression.getText(file) === 'useEffect' && node.arguments[0].getText(file).includes('apiClient.getAssessmentReview(assessmentId)')) effect = node.arguments[0];
  ts.forEachChild(node, visit);
}
visit(file);
assert(submit && effect);
function compile(node, env) {
  const code = ts.transpileModule(`const callback = ${node.getText(file)};`, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
  return vm.runInNewContext(code + '\ncallback;', env);
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return {promise, resolve, reject};
}
const flush = () => new Promise(resolve => setImmediate(resolve));

(async () => {
  const state = {};
  const results = {assessment_id: 'first', total_score: 40};
  const apiClient = {
    submitAssessment: async () => ({}),
    getAssessmentResults: async () => results,
    getAssessmentReview: () => { throw new Error('Submission must not wait for review'); },
  };
  const setters = {};
  for (const key of ['IsSubmitting','ExamResults','ExamReview','IsReviewLoading','ReviewError','ActiveTest','ShowSubmitModal','View','Toast']) setters['set'+key] = value => { state[key] = value; };
  await compile(submit, {activeAssessmentId: 'first', apiClient, ...setters})();
  assert.equal(state.ExamResults, results);
  assert.equal(state.View, 'Performance');
  assert.equal(state.IsSubmitting, false);
  assert.equal(state.ActiveTest, false);

  const pending = deferred();
  apiClient.getAssessmentReview = () => pending.promise;
  const cancel = compile(effect, {examResults: results, apiClient, ...setters})();
  assert.equal(state.IsReviewLoading, true);
  assert.equal(state.ExamResults, results);
  cancel();
  const next = deferred();
  apiClient.getAssessmentReview = () => next.promise;
  compile(effect, {examResults: {assessment_id: 'second'}, apiClient, ...setters})();
  next.resolve({review: ['second review']});
  await flush();
  pending.resolve({review: ['stale first review']});
  await flush();
  assert.equal(state.ExamReview[0], 'second review');
  assert.equal(state.IsReviewLoading, false);

  const failed = deferred();
  apiClient.getAssessmentReview = () => failed.promise;
  const reload = compile(effect, {examResults: results, apiClient, ...setters});
  reload();
  failed.reject(new Error('Network unavailable'));
  await flush();
  assert.equal(state.ExamResults, results);
  assert.match(state.ReviewError, /score is saved/);
  assert.equal(state.IsReviewLoading, false);
  apiClient.getAssessmentReview = async () => ({review: ['retry successful']});
  reload();
  await flush();
  assert.equal(state.ExamReview[0], 'retry successful');
  assert.equal(state.ReviewError, '');
  console.log('Review loading checks passed: immediate score, stale-request protection, failure and retry.');
})().catch(error => { console.error(error); process.exitCode = 1; });

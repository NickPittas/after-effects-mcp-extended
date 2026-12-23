import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync('src/scripts/mcp-bridge-auto.jsx', 'utf8');
const code = source.slice(source.indexOf('function aeNeedsUndoGroup('), source.indexOf('// Execute command'));
const log = [];
let depth = 0;
const handler = (args) => {
  log.push(`${args.operation}/${args.action}@${depth}`);
  if (args.fail) throw new Error('boom');
  return { name: args.layerName };
};
const context = vm.createContext({
  app: {
    beginUndoGroup() { assert.equal(depth, 0, 'nested undo group'); depth++; log.push('begin'); },
    endUndoGroup() { assert.equal(depth, 1, 'unbalanced undo group'); depth--; log.push('end'); },
  },
  ...Object.fromEntries(['Inspect', 'PropertyCommand', 'KeyframeCommand', 'EffectCommand', 'MaskCommand', 'ShapeCommand', 'TextCommand',
    'LayerCommand', 'CompositionCommand', 'ProjectCommand', 'RenderCommand', 'FrameCommand'].map((name) => [`ae${name}`, handler])),
});
vm.runInContext(code, context);
const run = (commands, extra = {}) => {
  log.length = 0;
  const response = JSON.parse(context.aeCommand({ operation: 'batch', action: 'run', commands, ...extra }));
  assert.equal(depth, 0);
  return response;
};
const step = (operation, action, parameters) => ({ operation, action, parameters });

let response = run([step('composition', 'create'), step('inspect', 'get'), step('layer', 'add', { layerName: 'Ball' }), step('frame', 'capture'), step('layer', 'update')]);
assert.equal(response.status, 'success');
assert.equal(response.data.succeeded, 5);
assert.equal(response.data.results[2].data.name, 'Ball');
assert.deepEqual(log, ['begin', 'composition/create@1', 'inspect/get@1', 'layer/add@1', 'end', 'frame/capture@0', 'begin', 'layer/update@1', 'end']);

response = run([step('layer', 'add'), step('layer', 'update', { fail: true }), step('layer', 'add')]);
assert.equal(response.status, 'error');
assert.match(response.message, /Command 2 \(layer\/update\) failed/);
assert.deepEqual([response.data.succeeded, response.data.failed, response.data.notRun], [1, 1, 1]);

response = run([step('layer', 'update', { fail: true }), step('layer', 'add')], { stopOnError: false });
assert.deepEqual([response.data.succeeded, response.data.failed, response.data.notRun], [1, 1, 0]);

// parameters must not replace the validated operation or action
response = run([step('layer', 'get', { operation: 'project', action: 'new' })]);
assert.ok(log.includes('layer/get@1'));

for (const bad of [[], [step('batch', 'run')], [step('layer', 'add'), {}], Array(51).fill(step('layer', 'add'))]) {
  response = run(bad);
  assert.equal(response.status, 'error');
  assert.deepEqual(log, [], 'nothing may run when validation fails');
}
console.log('Batch: ordering, undo grouping, failure handling and validation passed.');

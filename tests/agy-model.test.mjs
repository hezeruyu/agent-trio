import test from 'node:test';
import assert from 'node:assert/strict';
import {agyModel} from '../scripts/backends.mjs';

const neon = 'gemini-pro-orchestrator-neon';

test('agy new turns default to Orchestrator Neon, never the unsuffixed Carbon ID', () => {
  assert.equal(agyModel('exec', {}), neon);
  assert.equal(agyModel('exec', {model:neon}), neon);
  assert.equal(agyModel('exec', {model:'gemini-4-neon-high'}), 'gemini-4-neon-high');
});

test('agy preserves implicit resume and explicit selection', () => {
  assert.equal(agyModel('resume', {}), undefined);
  assert.equal(agyModel('resume', {model:neon}), neon);
  assert.equal(agyModel('resume', {model:'custom',reasoning:'high'}), 'custom');
});

test('incompatible orchestrator requests fail locally with an actionable argument error', () => {
  for (const options of [{reasoning:'high'}, {model:neon,reasoning:'low'},
    {model:'orchestrator-neon-high'}, {model:neon+'-high'}]) {
    assert.throws(() => agyModel('exec', options), e => e.exitCode === 5 && e.message.includes(neon));
  }
});

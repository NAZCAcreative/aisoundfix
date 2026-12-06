import assert from 'node:assert/strict';
import test from 'node:test';
import {createPresetStore} from '../frontend/js/studio-presets.js';

function memoryStorage() {
  const items = new Map();
  return {
    get length() { return items.size; },
    key: index => [...items.keys()][index] ?? null,
    getItem: key => items.get(key) ?? null,
    setItem: (key, value) => items.set(key, value),
    removeItem: key => items.delete(key)
  };
}

test('all committed effects survive reloading, without audio, selection or monitor settings', () => {
  const storage = memoryStorage();
  const settings = {repair:true, clarity:18, deess:27, width:38, restore:49, velvet:57,
    bass:61, rhythm:72, fullness:83, bits:12, dither:true};
  const input = {...settings, region:{start:15, end:19}, output:'vocals', volume:.8, track:'first'};
  const firstTab = createPresetStore(storage);
  const saved = firstTab.save('  보컬  ', input);
  assert.deepEqual(saved, {name:'보컬', recipe:settings});
  const secondTab = createPresetStore(storage);
  assert.deepEqual(secondTab.list(), [saved]);
  saved.recipe.clarity = 2;
  input.clarity = 23;
  assert.equal(secondTab.list()[0].recipe.clarity, 18);
  const neutral = firstTab.save('원래 음색', {dither:true, bits:0, fullness:0}).recipe;
  assert.equal(neutral.repair, false);
  assert.equal(neutral.clarity, 0);
  assert.ok(!('dither' in neutral || 'bits' in neutral || 'fullness' in neutral));
});

test('names normalize, overwrites are explicit and other tabs keep unrelated presets', () => {
  const storage = memoryStorage();
  storage.setItem('another-app', 'unrelated');
  const left = createPresetStore(storage), right = createPresetStore(storage);
  left.save('합창', {bits:8});
  right.save('클럽', {bass:75});
  const decomposed = ' 합창 '.normalize('NFD');
  assert.throws(() => right.save(decomposed, {bits:12}), {code:'duplicate'});
  assert.equal(left.list().find(preset => preset.name === '합창').recipe.bits, 8);
  right.save(decomposed, {bits:24}, {overwrite:true});
  assert.equal(left.list().find(preset => preset.name === '합창').recipe.bits, 24);
  left.remove('클럽');
  assert.throws(() => right.save('클럽', {bass:15}, {overwrite:true}), {code:'missing'});
  assert.deepEqual(right.list().map(item => item.name), ['합창']);
  assert.equal(storage.getItem('another-app'), 'unrelated');
});

test('validation and storage failures preserve the previously saved recipe', () => {
  const storage = memoryStorage(), store = createPresetStore(storage);
  const original = store.save('보컬', {fullness:61});
  assert.throws(() => store.save(' ', {}), /이름/);
  for (const input of [{bits:7}, {restore:150}, {rhythm:-1}, {repair:'false'}]) {
    assert.throws(() => store.save('보컬', input, {overwrite:true}));
  }
  storage.setItem = () => { throw new DOMException('Storage full', 'QuotaExceededError'); };
  assert.throws(() => store.save('보컬', {}, {overwrite:true}), /공간이 부족/);
  assert.deepEqual(store.list(), [original]);
});

test('a corrupted entry stays available for removal while other presets remain readable', () => {
  const storage = memoryStorage(), store = createPresetStore(storage);
  store.save('공간감', {velvet:72});
  const key = storage.key(0);
  const valid = store.save('보컬', {bits:8});
  storage.setItem(key, '{');
  const damaged = store.list().find(item => item.name === '공간감');
  assert.equal(damaged.recipe, null);
  assert.match(damaged.error, /공간감.*읽을 수 없습니다/);
  assert.ok(store.list().some(item => item.recipe?.bits === 8));
  assert.throws(() => store.save('공간감', {}), {code:'duplicate'});
  assert.equal(storage.getItem(key), '{');
  store.remove('공간감');
  assert.deepEqual(store.list(), [valid]);
});

test('a browser denying storage access reports the error when listing presets', () => {
  const blocked = createPresetStore({get length() { throw new DOMException('Blocked', 'SecurityError'); }});
  assert.throws(() => blocked.list(), /저장소에 접근할 수 없습니다/);
});

import assert from 'node:assert/strict';
import {File} from 'node:buffer';
import test from 'node:test';
import {archiveBatchItem, audioFileError, saveInDirectory, zipNames} from '../frontend/js/studio-batch.js';

const tracks = '/api/studio/tracks';
const archiveUrl = id => tracks + '/' + id + '/render?archive_only=true';
const versionResponse = id => new Response(null, {headers:{
  'X-Studio-Version':id, 'X-Studio-Export-Name':encodeURIComponent('원곡_260101-010203')
}});
const song = data => new File([data], 'mix.wav', {lastModified:42});

test('folder candidates use the single-track formats and file size limits', () => {
  const limit = 100 * 1024 * 1024;
  for (const name of ['take.WAV', 'mix.flac', 'voice.Mp3', 'track.m4a']) {
    assert.equal(audioFileError({name, size:limit}), '');
  }
  for (const [name, size] of [['mix.wav.txt', 1], ['empty.wav', 0], ['large.mp3', limit + 1]]) {
    assert.ok(audioFileError({name, size}));
  }
});

test('a separately picked copy of the sample reuses its track once, and other entries get their own WAV', async () => {
  const recipe = {bits:12, fullness:48};
  const body = JSON.stringify(recipe);
  const batch = {sampleFile:song('audio'), sampleId:'sample', sampleUsed:false, body};
  const first = {file:song('audio')}, second = {file:song('audio')};
  const calls = [];
  async function request(url, options) {
    calls.push(url);
    assert.equal(options.method, 'POST');
    if (url === tracks) {
      const uploaded = options.body.get('file');
      assert.equal(uploaded.name, second.file.name);
      assert.equal(await uploaded.text(), 'audio');
      return Response.json({id:'second'});
    }
    assert.equal(options.headers['Content-Type'], 'application/json');
    assert.equal(options.body, body);
    return versionResponse(url === archiveUrl('sample') ? 'v1' : 'v2');
  }
  assert.equal(await archiveBatchItem(first, batch, request), '/api/studio/history/sample/versions/v1');
  assert.equal(first.stem, '원곡_260101-010203');
  assert.equal(first.version, 'v1');
  recipe.bits = 8;
  assert.equal(await archiveBatchItem(second, batch, request), '/api/studio/history/second/versions/v2');
  assert.deepEqual(calls, [archiveUrl('sample'), tracks, archiveUrl('second')]);
});

test('different audio with identical name, size and timestamps cannot take the sample track', async () => {
  const bytes = new Uint8Array(1024 * 1024 + 1);
  const sampleFile = song(bytes);
  bytes[bytes.length - 1] = 1;
  const item = {file:song(bytes)};
  const batch = {sampleFile, sampleId:'sample', sampleUsed:false, body:'{}'};
  const calls = [];
  async function request(url, options) {
    calls.push(url);
    if (url === tracks) {
      const lastByte = await options.body.get('file').slice(-1).arrayBuffer();
      assert.equal(new Uint8Array(lastByte)[0], 1);
      return Response.json({id:'other'});
    }
    return versionResponse('v1');
  }
  assert.equal(await archiveBatchItem(item, batch, request), '/api/studio/history/other/versions/v1');
  assert.deepEqual(calls, [tracks, archiveUrl('other')]);
  assert.equal(batch.sampleUsed, false);
});

test('a failed render retries the registered track and requires a version for the download', async () => {
  const item = {file:song('take')};
  const batch = {sampleFile:null, body:'{"clarity":35}'};
  const calls = [];
  let renders = 0;
  async function request(url, options) {
    calls.push(url);
    if (url === tracks) return Response.json({id:'track'});
    assert.equal(options.body, batch.body);
    renders++;
    if (renders === 1) throw new Error('render failed');
    if (renders === 2) return new Response(null);
    return versionResponse('saved');
  }
  await assert.rejects(archiveBatchItem(item, batch, request), /render failed/);
  await assert.rejects(archiveBatchItem(item, batch, request), /WAV/);
  assert.equal(await archiveBatchItem(item, batch, request), '/api/studio/history/track/versions/saved');
  assert.deepEqual(calls, [tracks, archiveUrl('track'), archiveUrl('track'), archiveUrl('track')]);
});

test('saving a folder result preserves existing entries and retries a failed write using the archived version', async () => {
  const row = {link:'/api/studio/history/track/versions/saved', stem:'설정음원_123456'};
  const original = row.stem + '.mp3', occupied = row.stem + '_2.mp3', next = row.stem + '_3.mp3';
  const files = new Map([[original, {text:'original'}]]);
  let failWrite = true;
  const directory = {
    async getFileHandle(name, {create} = {}) {
      if (name === occupied) throw new DOMException('Directory', 'TypeMismatchError');
      if (files.has(name)) return files.get(name);
      if (!create) throw new DOMException('Not found', 'NotFoundError');
      const handle = {
        name, text:'',
        async createWritable() {
          return new WritableStream({
            write(chunk) {
              if (failWrite) throw new Error('Disk full');
              handle.text += new TextDecoder().decode(chunk);
            }
          });
        },
        isSameEntry:async other => handle === other,
        getFile:async () => ({size:handle.text.length})
      };
      files.set(name, handle);
      return handle;
    },
    removeEntry:async name => { files.delete(name); }
  };
  let downloads = 0;
  const request = async url => {
    assert.equal(url, row.link + '?format=mp3');
    downloads++;
    return new Response('encoded', {headers:{'Content-Type':'audio/mpeg'}});
  };
  await assert.rejects(saveInDirectory(directory, row, 'mp3', request), /Disk full/);
  assert.ok(!files.has(next));
  failWrite = false;
  assert.equal(await saveInDirectory(directory, row, 'mp3', request), next);
  assert.equal(files.get(original).text, 'original');
  assert.equal(files.get(next).text, 'encoded');
  assert.equal(downloads, 2);
});

test('ZIP results show the exact Unicode names written by the server and reject incomplete downloads', async () => {
  // A two-entry ZIP generated with the same Python zipfile writer as the API.
  const zip = new Blob([Buffer.from(
    'UEsDBBQAAAgAAJSshl3CQSQ1AwAAAAMAAAAWAAAA64W4656YKOuvueyKpClfdGFnLm1wM2FiY1BLAwQUAAAIAACUrIZdwkEkNQMAAAADAAAAGAAAAOuFuOuemCjrr7nsiqQpX3RhZ18yLm1wM2FiY1BLAQIUABQAAAgAAJSshl3CQSQ1AwAAAAMAAAAWAAAAAAAAAAAAAACAAQAAAADrhbjrnpgo66+57IqkKV90YWcubXAzUEsBAhQAFAAACAAAlKyGXcJBJDUDAAAAAwAAABgAAAAAAAAAAAAAAIABNwAAAOuFuOuemCjrr7nsiqQpX3RhZ18yLm1wM1BLBQYAAAAAAgACAIoAAABwAAAAAAA=',
    'base64'
  )]);
  assert.deepEqual(await zipNames(zip, 2), ['노래(믹스)_tag.mp3', '노래(믹스)_tag_2.mp3']);
  await assert.rejects(zipNames(zip.slice(0, -1), 2), /ZIP/);
  await assert.rejects(zipNames(zip, 3), /파일 수/);
});

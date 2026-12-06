const tracks = '/api/studio/tracks';
const $ = id => document.getElementById(id);
const pathOf = file => file.webkitRelativePath || file.name;

export function audioFileError(file) {
  if (!/\.(mp3|wav|flac|m4a)$/i.test(file.name)) return 'WAV, FLAC, MP3, M4A 파일을 선택하세요.';
  if (!file.size) return '파일이 비어 있습니다.';
  if (file.size > 100 * 1024 * 1024) return '100 MB 이하의 음원을 선택하세요.';
  return '';
}

export function uploadOptions(file) {
  const body = new FormData();
  body.append('file', file, file.name);
  return {method:'POST', body};
}

// A single-file picker and a directory picker can return different File objects
// for the same song. Reuse the sample track only after checking its contents.
async function sameFile(file, sample) {
  if (!sample || file.name !== sample.name || file.size !== sample.size || file.lastModified !== sample.lastModified) return false;
  if (file === sample) return true;
  const chunk = 1024 * 1024;
  for (let start = 0; start < file.size; start += chunk) {
    const [a, b] = await Promise.all([file, sample].map(async source =>
      new Uint8Array(await source.slice(start, start + chunk).arrayBuffer())));
    if (!a.every((byte, index) => byte === b[index])) return false;
  }
  return true;
}

export async function archiveBatchItem(item, batch, request) {
  if (!item.id) {
    if (!batch.sampleUsed && await sameFile(item.file, batch.sampleFile)) {
      item.id = batch.sampleId;
      batch.sampleUsed = true;
    } else {
      const response = await request(tracks, uploadOptions(item.file));
      item.id = (await response.json()).id;
    }
  }
  try {
    const response = await request(tracks + '/' + item.id + '/render?archive_only=true', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:batch.body
    });
    const version = response.headers.get('X-Studio-Version');
    if (!version) throw new Error('저장된 WAV의 버전을 확인할 수 없습니다.');
    const stem = decodeURIComponent(response.headers.get('X-Studio-Export-Name') || '');
    if (!stem || /[/\\]/.test(stem)) throw new Error('출력 파일 이름을 확인할 수 없습니다.');
    item.version = version;
    item.stem = stem;
    return '/api/studio/history/' + item.id + '/versions/' + version;
  } catch (error) {
    if (error.status === 404) item.id = null;
    throw error;
  }
}

export async function saveInDirectory(directory, row, format, request) {
  const response = await request(row.link + (format === 'mp3' ? '?format=mp3' : ''));
  const type = response.headers.get('Content-Type')?.split(';')[0];
  if (!response.body || !(format === 'mp3' ? type === 'audio/mpeg' : ['audio/wav','audio/x-wav','audio/wave','audio/vnd.wave'].includes(type))) {
    await response.body?.cancel();
    throw new Error(format.toUpperCase() + ' 파일을 받지 못했습니다.');
  }
  async function reserve() {
    for (let n = 1; ; n++) {
      const name = row.stem + (n === 1 ? '' : '_' + n) + '.' + format;
      try {
        await directory.getFileHandle(name);
      } catch (error) {
        if (error.name === 'TypeMismatchError') continue; // A directory has this name.
        if (error.name !== 'NotFoundError') throw error;
        const created = await directory.getFileHandle(name, {create:true});
        if (!(await created.getFile()).size) return created;
      }
    }
  }
  let handle;
  try {
    // Reserve a fresh name before streaming. Other studio tabs see the new file.
    const locks = globalThis.navigator?.locks;
    handle = locks ? await locks.request('aisoundfix-output-name', reserve) : await reserve();
    const writable = await handle.createWritable();
    await response.body.pipeTo(writable);
    return handle.name;
  } catch (error) {
    await response.body?.cancel().catch(() => {});
    if (handle) {
      try {
        const existing = await directory.getFileHandle(handle.name);
        if (await handle.isSameEntry(existing) && !(await existing.getFile()).size) await directory.removeEntry(handle.name);
      } catch {}
    }
    throw error;
  }
}

// Read the server's final member names, including collision suffixes. Only the
// central directory is loaded into JS memory, even for a multi-gigabyte ZIP.
export async function zipNames(blob, count) {
  const view = async (start, end) => new DataView(await blob.slice(start, end).arrayBuffer());
  const end = await view(blob.size - 22, blob.size);
  if (end.byteLength !== 22 || end.getUint32(0, true) !== 0x06054b50) throw new Error('ZIP 다운로드가 완전하지 않습니다.');
  let length = end.getUint32(12, true), offset = end.getUint32(16, true);
  if (length === 0xffffffff || offset === 0xffffffff) {
    const locator = await view(blob.size - 42, blob.size - 22);
    const start = Number(locator.getBigUint64(8, true));
    const zip64 = await view(start, start + 56);
    length = Number(zip64.getBigUint64(40, true));
    offset = Number(zip64.getBigUint64(48, true));
  }
  const entries = await view(offset, offset + length);
  const names = [], decoder = new TextDecoder();
  for (let pos = 0; pos < entries.byteLength;) {
    if (entries.getUint32(pos, true) !== 0x02014b50) throw new Error('ZIP 파일 목록을 읽을 수 없습니다.');
    const size = entries.getUint16(pos + 28, true);
    names.push(decoder.decode(new Uint8Array(entries.buffer, pos + 46, size)));
    pos += 46 + size + entries.getUint16(pos + 30, true) + entries.getUint16(pos + 32, true);
  }
  if (names.length !== count) throw new Error('ZIP에 저장된 파일 수를 확인하세요.');
  return names;
}

async function downloadZip(group, format, request) {
  const items = group.map(row => ({track_id:row.id, version:row.version}));
  const response = await request('/api/studio/exports/zip', {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({format, items})
  });
  const blob = await response.blob();
  const names = await zipNames(blob, group.length);
  const disposition = response.headers.get('Content-Disposition') || '';
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
  const plain = /filename="([^"]+)"/i.exec(disposition);
  const save = document.createElement('a');
  save.download = encoded ? decodeURIComponent(encoded[1]) : plain?.[1] || 'AIsoundFix.zip';
  const url = URL.createObjectURL(blob);
  save.href = url;
  document.body.append(save);
  save.click();
  save.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return names;
}

export function setupBatch({request, openSample, getStudio, historyChanged}) {
  const panel = $('batch-panel'), picker = $('batch-input'), pick = $('batch-pick');
  const select = $('batch-sample'), open = $('batch-open-sample'), run = $('batch-run');
  const clear = $('batch-clear'), status = $('batch-status'), details = $('batch-details');
  const format = $('batch-format'), destination = $('batch-destination');
  const progress = $('batch-progress'), progressArea = $('batch-progress-area');
  const directorySupported = typeof window.showDirectoryPicker === 'function';
  destination.querySelector('[value="directory"]').disabled = !directorySupported;
  destination.value = directorySupported ? 'directory' : 'zip';
  let rows = [], currentOption, batch = null, busy = false, opening = false, completed = 0, archived = 0, pickerNote = '';

  function selectedRow() {
    return select.value === 'current' ? null : rows[select.value];
  }

  function refresh() {
    if (panel.hidden || !rows.length) return;
    const {track, loading, ready, trial} = getStudio();
    const current = track && !track.stemPair;
    const selected = selectedRow();
    const active = current && (!selected || selected.id === track.id);
    if (!batch) {
      const label = current ? '현재 트랙 · ' + track.name : '현재 트랙 없음';
      if (currentOption.text !== label) currentOption.text = label;
      currentOption.disabled = !current;
    }
    const remaining = rows.length - completed;
    pick.disabled = clear.disabled = opening || busy;
    select.disabled = format.disabled = opening || busy || !!batch;
    destination.disabled = opening || busy || !!batch || !directorySupported;
    open.hidden = !selected || !!batch;
    open.disabled = opening || loading || active;
    open.textContent = active ? '샘플 열림' : '샘플 열기';
    run.disabled = busy || opening || (batch ? !remaining : !active || !ready || trial);
    if (busy) {
      run.textContent = '일괄 처리 중…';
      return;
    }
    run.textContent = !batch ? '폴더 전체에 적용' : remaining ? '실패한 ' + remaining + '곡 다시 시도' : '일괄 처리 완료';
    let note;
    if (pickerNote) note = pickerNote;
    else if (batch) {
      const target = batch.mode === 'zip' ? 'ZIP 다운로드를 시작했습니다.' : '파일별 결과에서 저장 위치를 확인하세요.';
      note = '완료 ' + completed + '곡 · 실패 ' + remaining + '곡.' + (completed ? ' ' + target : '');
    }
    else if (opening || loading) note = '샘플을 준비하고 있습니다.';
    else if (!active) note = '설정할 샘플 한 곡을 선택하고 열어주세요.';
    else if (trial) note = '미리듣기 중입니다. 샘플에서 효과를 적용하거나 취소하세요.';
    else if (!ready) note = '샘플의 마스터 출력이 준비되면 일괄 적용할 수 있습니다.';
    else note = '‘' + track.name + '’의 설정을 적용합니다. ' + (destination.value === 'directory' ? '실행하면 저장 폴더를 한 번 선택합니다.' : '처리한 파일을 ZIP으로 내려받습니다.');
    if (status.textContent !== note) status.textContent = note;
  }

  function updateProgress() {
    progressArea.hidden = !batch;
    progress.max = 2 * rows.length || 1;
    progress.value = archived + completed;
    const savedLabel = batch?.mode === 'zip' ? 'ZIP에 포함 ' : '저장 완료 ';
    $('batch-progress-count').textContent = '보정 ' + archived + '/' + rows.length + '곡 · ' + savedLabel + completed + '/' + rows.length + '곡';
  }

  function showRow(row, note) {
    const label = pathOf(row.file);
    row.result.replaceChildren(label + ' · ' + note);
    if (!row.link) return;
    for (const kind of ['WAV', 'MP3']) {
      const save = document.createElement('a');
      save.href = kind === 'MP3' ? row.link + '?format=mp3' : row.link;
      save.download = '';
      save.textContent = kind + ' 받기';
      save.setAttribute('aria-label', label + ' ' + save.textContent);
      row.result.append(save);
    }
  }

  function finished(row, name) {
    row.savedName = name;
    completed++;
    showRow(row, batch.mode === 'zip' ? 'ZIP에 포함 · ' + name : '저장 완료 · ' + batch.directoryName + '/' + name);
  }

  function failed(row, error) {
    if (row.link && error.status === 404) {
      row.link = null;
      archived--;
    }
    showRow(row, '실패 · ' + error.message);
  }

  function chooseFolder(files) {
    if (!files.length || busy || opening) return;
    batch = null;
    completed = archived = 0;
    pickerNote = '';
    const folder = files[0].webkitRelativePath?.split('/')[0] || '선택한 파일';
    const candidates = files.filter(file => !audioFileError(file));
    const collator = new Intl.Collator('ko', {numeric:true});
    candidates.sort((a, b) => collator.compare(pathOf(a), pathOf(b)));
    const skipped = files.length - candidates.length;
    rows = candidates.map(file => ({file, id:null, link:null, result:document.createElement('li')}));
    $('batch-summary').textContent = folder + ' · 대상 ' + rows.length + '곡' + (skipped ? ' · 제외 ' + skipped + '개' : '');
    details.open = false;
    details.hidden = !rows.length;
    const options = document.createDocumentFragment(), results = document.createDocumentFragment();
    currentOption = new Option('현재 트랙', 'current');
    options.append(currentOption);
    for (const [index, row] of rows.entries()) {
      const path = pathOf(row.file);
      options.append(new Option(path, String(index)));
      row.result.textContent = path + ' · 대기';
      results.append(row.result);
    }
    select.replaceChildren(options);
    $('batch-files').replaceChildren(results);
    updateProgress();
    const {track} = getStudio();
    select.value = track && !track.example && !track.stemPair ? 'current' : '0';
    panel.hidden = false;
    select.disabled = open.disabled = run.disabled = !rows.length;
    format.disabled = !rows.length;
    destination.disabled = !rows.length || !directorySupported;
    open.hidden = !rows.length;
    if (rows.length) refresh();
    else {
      run.textContent = '폴더 전체에 적용';
      status.textContent = '처리할 음원이 없습니다. 파일당 100 MB 이하인 WAV, FLAC, MP3, M4A 음원이 담긴 폴더를 선택하세요.';
    }
  }

  open.onclick = async () => {
    const row = selectedRow();
    if (!row || open.disabled) return;
    opening = true;
    pickerNote = '';
    refresh();
    try { await openSample(row); }
    finally { opening = false; refresh(); }
  };
  run.onclick = async () => {
    if (run.disabled || busy) return;
    pickerNote = '';
    let plan = batch;
    if (!batch) {
      const studio = getStudio();
      const settings = {...studio.recipe};
      delete settings.region;
      plan = {body:JSON.stringify(settings), sampleId:studio.track.id, sampleFile:studio.file,
        sampleUsed:rows.some(row => row.id === studio.track.id), format:format.value, mode:destination.value};
    }
    busy = true;
    refresh();
    try {
      if (plan.mode === 'directory' && !plan.directory) {
        status.textContent = '완성된 파일을 저장할 폴더를 선택하세요.';
        try {
          plan.directory = await window.showDirectoryPicker({mode:'readwrite'});
          plan.directoryName = plan.directory.name;
        } catch (error) {
          pickerNote = error.name === 'AbortError' ? '저장 폴더 선택을 취소했습니다.' : '폴더를 열지 못했습니다. 쓰기 가능한 폴더를 선택하세요. ' + error.message;
          return;
        }
      }
      batch = plan;
      details.open = true;
      updateProgress();
      let zipRows = [];
      let needsPermission = false;
      for (const row of rows) {
        if (row.savedName) continue;
        const path = pathOf(row.file);
        try {
          if (!row.link) {
            status.textContent = path + ' 보정 중… 이 탭을 열어 두세요.';
            showRow(row, '보정 중…');
            row.link = await archiveBatchItem(row, batch, request);
            archived++;
            updateProgress();
          }
          if (batch.mode === 'zip') {
            zipRows.push(row);
            showRow(row, '보정 완료 · ZIP 저장 대기');
          } else {
            status.textContent = path + ' · ' + batch.format.toUpperCase() + ' 저장 중…';
            showRow(row, '저장 중…');
            const name = await saveInDirectory(batch.directory, row, batch.format, request);
            finished(row, name);
          }
        } catch (error) {
          if (error.name === 'NotAllowedError' || error.name === 'SecurityError') needsPermission = true;
          failed(row, error);
        }
        updateProgress();
      }
      if (needsPermission) batch.directory = null;
      while (zipRows.length) {
        status.textContent = zipRows.length + '곡을 ' + batch.format.toUpperCase() + ' ZIP으로 묶는 중… 이 탭을 열어 두세요.';
        try {
          const names = await downloadZip(zipRows, batch.format, request);
          zipRows.forEach((row, index) => finished(row, names[index]));
          break;
        } catch (error) {
          const rejected = zipRows.find(row => row.id === error.failedTrack && row.version === error.failedVersion);
          if (!rejected) {
            for (const row of zipRows) showRow(row, 'ZIP 저장 실패 · ' + error.message);
            break;
          }
          failed(rejected, error);
          zipRows = zipRows.filter(row => row !== rejected);
        }
      }
      updateProgress();
    } finally {
      busy = false;
      refresh();
      if (batch) historyChanged();
    }
  };
  pick.onclick = () => picker.click();
  picker.onchange = () => { chooseFolder(Array.from(picker.files)); picker.value = ''; };
  select.onchange = destination.onchange = format.onchange = () => { pickerNote = ''; refresh(); };
  clear.onclick = () => {
    if (busy || opening) return;
    panel.hidden = true;
    rows = [];
    batch = null;
    select.replaceChildren();
    $('batch-files').replaceChildren();
    pick.focus();
  };
  return {refresh};
}

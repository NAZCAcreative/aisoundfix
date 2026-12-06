import { StudioPlayer, hasSignalChange } from './studio-player.js?v=20261207-master';
import { paintIcons, filterGraph, envelope, drawWave } from './studio-visuals.js?v=20261207-flow';
import { setupHistory } from './studio-history.js?v=20261206-mp3';
import { setupStemPair } from './studio-stems.js';
import { setupSelection } from './studio-selection.js?v=20261207-flow2';
import { setupBatch, audioFileError, uploadOptions } from './studio-batch.js?v=20261206-autosave';
import { setupPresetControls } from './studio-preset-controls.js?v=20261207-master';

const $ = id => document.getElementById(id);
const all = selector => [...document.querySelectorAll(selector)];
// Every effect is one card with one switch and one slider. Turning a card on
// changes the B side right away; there is no separate preview/apply step.
const filters = [
  { key:'clarity', group:'main', name:'선명도', type:'소리가 먹먹할 때', description:'뭉친 저중역을 정리하고 멜로디의 윤곽을 살립니다.', value:36 },
  { key:'deess', group:'main', name:'치찰음 완화', type:'ㅅ 소리가 튈 때', description:'튀는 ㅅ 발음과 거친 심벌의 고역을 눌러줍니다.', value:35 },
  { key:'fullness', group:'main', name:'풍성함', type:'소리가 얇을 때', description:'낮은 음역을 올려 베이스와 킥을 두껍게 합니다.', value:65 },
  { key:'width', group:'main', name:'입체감', type:'소리가 좁을 때', description:'중앙의 소리는 유지하고 좌우 공간을 넓힙니다.', value:65 },
  { key:'restore', group:'main', name:'AI 압축 복원', type:'저음질 MP3일 때', description:'AI가 압축으로 손상된 소리의 디테일을 추정해 보완합니다.', value:55 },
  { key:'velvet', group:'lab', name:'벨벳 룸', type:'잔향', description:'스네어와 보컬 뒤로 부풀었다가 어두워지는 잔향을 펼칩니다.', value:68 },
  { key:'bass', group:'lab', name:'고스트 베이스', type:'가상 저음', description:'저음에 배음을 더해 작은 스피커에서도 베이스 라인이 들리게 합니다.', value:72 },
  { key:'rhythm', group:'lab', name:'리듬 포커스', type:'타격감', description:'길게 울리는 음을 뒤로 보내고 킥과 스네어의 타격을 앞으로 꺼냅니다.', value:78 }
];
const labFilters = filters.filter(f=>f.group==='lab');
const liveKeys = ['fullness','width'];
const recommended = {bits:24,width:73,clarity:36,deess:35};
const repairKinds = ['peaks','band'];
const repairNames = {peaks:'잘린 피크 복원',band:'고역 복원'};
const player = new StudioPlayer(refreshTransport);
const state = Object.fromEntries(filters.map(f=>[f.key,{enabled:false,value:f.value}]));
const quant = {bits:0,dither:false,last:16};
// Whole-track stages: the vocal is replaced, loudness is set on the final mix.
let vocalEnhance=false, loudnessTarget=0;
const nodes = {};
let track=null, loading=false, loadSerial=0, loadRequest=null;
let trackFile=null;
let requestedTrackName='';
let requestedTrackId=null;
let requestedVersion=null;
let renderedKey='', master=null, renderTimer=0, activeRender=null, preferred='processed';
let savingFormat='';
let renderFailed=false;
let stemRequest=null, stemLinks=null;
let repairEnabled=false;
// selectedRange is what loops in the player. It limits the effects only while
// the "이 구간만" scope is chosen; appliedRange is the range the output uses.
let selectedRange=null, appliedRange=null, scopeRegion=false;
const selection=setupSelection({
  duration:()=>track?.duration || 0, select:selectRange, message,
  seek(time) {player.seek(time)}
});
let frame=0;
let wavePeaks={};
const cache=new Map();
const base = id => '/api/studio/tracks/'+id;
const timestamp = t => Math.floor(t/60)+':'+String(Math.floor(t%60)).padStart(2,'0');
function cueTime(seconds) {
  const ticks=Math.round(seconds*100), fraction=ticks%100;
  return timestamp(ticks/100)+(fraction?'.'+String(fraction).padStart(2,'0').replace(/0$/,''):'');
}
const keyOf = recipe => JSON.stringify(recipe);
function setText(id,text) {
  const node=$(id);
  if(node.textContent!==text) node.textContent=text;
}
function exportName(response) {
  const encoded=response.headers.get('X-Studio-Export-Name');
  return encoded ? decodeURIComponent(encoded) : null;
}
function mono() {return (track?.vocalChannels ?? track?.channels)===1}
function recipe() {
  const settings={repair:repairEnabled};
  for(const {key} of filters) {
    const amount=state[key].enabled ? state[key].value : 0;
    if(amount || key!=='fullness') settings[key]=amount;
  }
  if(quant.bits) {
    settings.bits=quant.bits;
    if(quant.dither) settings.dither=true;
  }
  if(vocalEnhance) settings.vocal=true;
  if(loudnessTarget) settings.lufs=loudnessTarget;
  if(appliedRange && hasProcessing(settings)) settings.region=appliedRange;
  return settings;
}
function hasProcessing(settings=recipe()) {return settings.repair || settings.bits>0 || !!settings.vocal || !!settings.lufs || filters.some(f=>settings[f.key]>0)}
function rangeLabel(region) {return region ? cueTime(region.start)+'–'+cueTime(region.end) : '전체 곡'}
function effectNames(settings=recipe()) {
  const names=filters.filter(f=>settings[f.key]>0).map(f=>f.name+' '+settings[f.key]+'%');
  if(settings.vocal) names.unshift('AI 보컬 보정');
  if(settings.bits) names.push(settings.bits+'비트 양자화'+(settings.dither?' + 디더':''));
  if(settings.lufs) names.push('음량 −'+(-settings.lufs)+' LUFS');
  if(settings.repair) names.unshift(repairNames[track?.analysis?.kind] || '자동 복원');
  return names;
}
function describeRecipe(settings) {
  const names=effectNames({...settings,repair:false});
  if(settings.repair) names.unshift('자동 복원');
  if(settings.region) names.unshift(rangeLabel(settings.region));
  return names.join(' + ') || '보정 없음';
}
function ready() {return !!track && !!master && renderedKey===keyOf(recipe()) && !loading}
function canExport() {return !savingFormat && ready()}
function message(text) {
  const box=$('notice');
  box.querySelector('span').textContent=text || '';
  box.hidden=!text;
}
async function request(url,options={}) {
  const res=await fetch(url,options);
  if(!res.ok) {
    let detail;
    try {detail=(await res.json()).detail} catch {}
    const error=new Error(typeof detail==='string' ? detail : '요청을 완료하지 못했습니다. 잠시 후 다시 시도하세요.');
    error.status=res.status;
    error.failedTrack=res.headers.get('X-Studio-Failed-Track');
    error.failedVersion=res.headers.get('X-Studio-Failed-Version');
    throw error;
  }
  return res;
}
function engine(online) {
  document.querySelector('.engine').classList.toggle('online',online);
  $('engine-state').lastElementChild.textContent=online?'엔진 연결됨':'엔진 연결 안 됨';
}
function iconIn(button,icon) {
  const node=button.querySelector('i');
  if(node.dataset.icon!==icon) {node.dataset.icon=icon; paintIcons(button)}
}
function meter(id,value,unit) {
  const target=$(id);
  target.replaceChildren();
  target.append(Number.isFinite(value)?value.toFixed(1):'—');
  const small=document.createElement('small');
  small.textContent=' '+unit;
  target.append(small);
}
function renderStatus(text,activity='',stats=null) {
  $('render-status').textContent=text;
  meter('lufs',stats?.lufs,'LUFS');meter('peak',stats?.truePeak,'dBTP');
  $('monitor-state').textContent=activity;
  $('monitor-state').hidden=!activity;
  $('export-bar').classList.toggle('is-busy',Boolean(activity));
}
function showMaster() {
  const names=effectNames();
  const settings=names.length ? rangeLabel(appliedRange)+' · '+names.join(' + ') :
    '보정 없음 · 원본 그대로 저장됩니다'+(master.stats.ceilingGain<1?' (출력 피크만 조정)':'');
  renderStatus(settings,'',master.stats);
}
function diagnosisSummary(kind) {
  if(loading) return '‘'+requestedTrackName+'’에서 자동으로 고칠 수 있는 문제를 찾고 있습니다.';
  if(!track) return requestedTrackName?'음원을 열지 못했습니다. ‘음원 열기’로 파일을 다시 선택하세요.':'음원을 열면 자동으로 고칠 수 있는 문제를 찾습니다.';
  if(kind==='peaks') {
    return '잘려서 평평해진 피크 '+track.analysis.peakCount.toLocaleString('ko-KR')+'곳을 찾았습니다. 켜면 파형의 꼭대기를 복원합니다.';
  }
  if(kind==='band') {
    return track.bitrate+' kbps MP3에서 '+(track.analysis.edgeHz/1000).toLocaleString('ko-KR')+' kHz 위의 고음이 급격히 줄었습니다. 켜면 높은 음역을 보완합니다.';
  }
  return '자동으로 고칠 문제(잘린 피크, 저음질 MP3의 고역 손실)는 찾지 못했습니다. 아래에서 필요한 보정을 직접 켜세요.';
}
function drawDiagnosis() {
  const kind=loading ? null : track?.analysis?.kind;
  const eligible=repairKinds.includes(kind);
  $('repair-card').dataset.state=eligible ? (repairEnabled?'on':'available') : 'idle';
  setText('repair-name',eligible?repairNames[kind]:'자동 복원');
  setText('repair-badge',loading?'분석 중':eligible?(repairEnabled?(ready()?'적용됨':'적용 중'):'추천'):'');
  setText('diagnosis-detail',diagnosisSummary(kind));
  const toggle=$('repair-toggle');
  toggle.hidden=!eligible;
  toggle.setAttribute('aria-checked',String(eligible && repairEnabled));
  toggle.setAttribute('aria-label',eligible?repairNames[kind]:'자동 복원');
  const comparing=!!player.region && !selectedRange;
  $('recommend').hidden=!eligible || !track.analysis.preview || !!selectedRange;
  $('recommend').lastElementChild.textContent=comparing?'전체 곡으로 돌아가기':'변화가 큰 구간 듣기';
  iconIn($('recommend'),comparing?'music':'play');
}
function buildFilters() {
  for(const f of filters) {
    const card=document.createElement('article');
    card.className='filter';
    card.dataset.key=f.key;
    card.innerHTML='<div class="filter-top"><span class="filter-type">'+f.type+'</span><button type="button" class="switch" role="switch" aria-label="'+f.name+'" aria-checked="false"></button></div>'+
      '<h3>'+f.name+'</h3><p>'+f.description+'</p><div class="graph"><canvas aria-hidden="true"></canvas></div>'+
      '<div class="filter-control"><label for="mix-'+f.key+'">강도</label><input id="mix-'+f.key+'" type="range" min="0" max="100" value="0" aria-label="'+f.name+' 강도"><output for="mix-'+f.key+'">0%</output></div>';
    if(f.group==='lab') $('fx-lab').insertBefore(card,$('quant-card'));
    else $('fx-main').insertBefore(card,$('vocal-card'));
    const toggle=card.querySelector('.switch'), slider=card.querySelector('input');
    nodes[f.key]={card,toggle,slider,canvas:card.querySelector('canvas'),output:card.querySelector('output')};
    toggle.addEventListener('click',()=>{
      state[f.key].enabled=!state[f.key].enabled;
      if(f.key==='restore' && state.restore.enabled && track.analysis?.kind==='band') repairEnabled=false;
      changed();
    });
    slider.addEventListener('input',()=>{
      const amount=Number(slider.value);
      state[f.key].enabled=amount>0;
      if(amount>0) state[f.key].value=amount;
      if(f.key==='restore' && amount>0 && track.analysis?.kind==='band') repairEnabled=false;
      changed();
    });
  }
  $('vocal-toggle').onclick=()=>{vocalEnhance=!vocalEnhance;changed()};
  $('loudness').onchange=e=>{loudnessTarget=Number(e.target.value);changed({immediate:true})};
  $('quant-toggle').onclick=()=>{
    quant.bits=quant.bits ? 0 : quant.last;
    if(!quant.bits) quant.dither=false;
    changed();
  };
  $('quant-bits').onchange=e=>{quant.bits=quant.last=Number(e.target.value);changed()};
  $('quant-dither').onchange=e=>{quant.dither=!!quant.bits && e.target.checked;changed()};
}
function drawFilters() {
  const locked=loading || !track;
  for(const f of filters) {
    const s=state[f.key], n=nodes[f.key], monoWidth=f.key==='width' && !locked && mono();
    const value=s.enabled?s.value:0;
    n.card.dataset.enabled=String(s.enabled);
    n.toggle.disabled=n.slider.disabled=locked || monoWidth;
    n.toggle.setAttribute('aria-checked',String(s.enabled));
    n.slider.value=value;
    n.slider.style.setProperty('--fill',value+'%');
    n.slider.setAttribute('aria-valuetext',value?value+'퍼센트':'꺼짐');
    n.output.textContent=value+'%';
    n.card.querySelector('p').textContent=monoWidth?(track.stemPair?'스테레오 보컬 스템에서 사용할 수 있습니다.':'스테레오 음원에서 사용할 수 있습니다.'):f.description;
    filterGraph(n.canvas,f.key,s.value,s.enabled,getComputedStyle(n.card).getPropertyValue('--accent').trim());
  }
  $('quant-card').dataset.enabled=String(!!quant.bits);
  $('quant-toggle').setAttribute('aria-checked',String(!!quant.bits));
  $('quant-bits').value=quant.bits || quant.last;
  $('quant-dither').checked=quant.dither;
  $('quant-toggle').disabled=$('quant-bits').disabled=locked;
  $('quant-dither').disabled=locked || !quant.bits;
  $('vocal-card').dataset.enabled=String(vocalEnhance);
  $('vocal-toggle').setAttribute('aria-checked',String(vocalEnhance));
  $('vocal-toggle').disabled=$('loudness').disabled=locked;
  $('loudness').value=String(loudnessTarget);
  const active=filters.filter(f=>state[f.key].enabled).length+(quant.bits?1:0)+(repairEnabled?1:0)+(vocalEnhance?1:0);
  const labCount=labFilters.filter(f=>state[f.key].enabled).length+(quant.bits?1:0);
  setText('fx-count',active?active+'개 켜짐':'꺼짐');
  $('fx-count').dataset.on=String(active>0);
  setText('lab-count',labCount+'개 켜짐');
  $('lab-count').dataset.on=String(labCount>0);
  $('reset').disabled=locked || !active;
  $('tone-preset').disabled=locked;
}
function revealLab() {
  if(quant.bits || labFilters.some(f=>state[f.key].enabled)) $('fx-lab-group').open=true;
}
function setRecipe(values) {
  quant.bits=values.bits || 0;
  quant.dither=!!values.bits && !!values.dither;
  if(quant.bits) quant.last=quant.bits;
  vocalEnhance=!!values.vocal;
  loudnessTarget=values.lufs || 0;
  for(const {key,value} of filters) {
    const next=values[key] || 0;
    state[key].enabled=next>0 && !(key==='width' && mono());
    state[key].value=next || value;
  }
}
function drawTimeline() {
  const time=player.position(), duration=player.duration;
  $('elapsed').textContent=timestamp(time);
  $('seek').value=duration?Math.round(time/duration*1000):0;
  $('seek').setAttribute('aria-valuetext',timestamp(time)+' / '+timestamp(duration));
  drawWave($('waveform'),player.audition?wavePeaks.original:wavePeaks[player.mode],duration?time/duration:0,player.mode);
}
function animate() {
  frame=0;
  drawTimeline();
  if(player.playing) frame=requestAnimationFrame(animate);
}
function playingStem() {
  return [$('vocals-audio'),$('instrumental-audio')].find(audio=>!audio.paused && !audio.ended);
}
function refreshComparison() {
  const available=!!player.original && !loading;
  const effects=effectNames();
  const rendered=ready() || !!player.audition;
  const noDifference=rendered && effects.length>0 && !player.canCompare;
  for(const button of all('[data-mode]')) {
    const mode=button.dataset.mode;
    button.setAttribute('aria-pressed',String(player.mode===mode));
    button.disabled=!available || (mode==='processed' && (!effects.length || noDifference));
  }
  let note;
  if(!available) note=loading?'음원을 준비하고 있습니다.':'음원을 열면 원본과 보정을 비교할 수 있습니다.';
  else if(!effects.length) note='아래 ‘보정’에서 효과를 켜면 B로 들을 수 있습니다.';
  else if(renderFailed) note='보정본을 만들지 못했습니다. B를 눌러 다시 시도하세요.';
  else if(!rendered) note='보정본을 만드는 중… 끝나면 '+(preferred==='processed'?'B로 전환합니다.':'B를 들을 수 있습니다.');
  else if(noDifference) note=Math.abs(player.ceilingGain-1)>.001?'음량만 달라졌습니다. ‘음량 맞춤’을 끄면 B에서 차이를 들을 수 있습니다.':'원본과 차이가 거의 없습니다. 강도를 올려 보세요.';
  else if(!player.signalChanged && !player.audition) note='음량만 달라졌습니다. ‘음량 맞춤’을 끄면 차이를 들을 수 있습니다.';
  else note=player.mode==='processed'?'B 보정 · '+rangeLabel(appliedRange)+'에 적용':'A 원본 · B를 누르면 보정본을 듣습니다.';
  if(available && playingStem()) note='스템 재생 중 · A/B를 누르면 같은 위치에서 전체 믹스를 듣습니다.';
  setText('compare-note',note);
}
function refreshTransport() {
  drawDiagnosis();
  const available=!!track && !loading;
  setText('region-hint',selectedRange?'선택 구간 '+rangeLabel(selectedRange):'파형을 드래그하면 그 구간만 반복해 듣고 보정할 수 있습니다.');
  $('scope').hidden=!available || !selectedRange;
  for(const button of all('[data-scope]')) {
    button.setAttribute('aria-pressed',String((button.dataset.scope==='region')===scopeRegion));
  }
  const playLabel=player.playing?'일시정지':player.pendingStart?'재생 취소':'재생';
  $('play').disabled=loading || !player.original;
  $('play').setAttribute('aria-label',playLabel);
  $('play').title=playLabel+' · Space';
  iconIn($('play'),player.pendingStart?'close':player.playing?'pause':'play');
  $('loop').setAttribute('aria-pressed',String(!!player.region || player.loop));
  $('loop').setAttribute('aria-label',player.region?'구간 반복 해제':selectedRange?'선택 구간 반복':'전체 반복 재생');
  selection.mark(selectedRange || player.region);
  const match=$('match');
  const unmeasurable=!!player.audition || (!!track && !loading && (!Number.isFinite(player.originalLevel) || (ready() && !!player.processed && !player.levelsMeasured)));
  match.disabled=loading || !track || unmeasurable;
  match.setAttribute('aria-pressed',String(!match.disabled && player.levelMatch));
  match.lastElementChild.textContent=player.audition?'동일 게인':unmeasurable?'음량 측정 불가':'음량 맞춤';
  match.title=player.audition?'실시간 효과는 원본과 같은 재생 게인으로 비교합니다.':unmeasurable?'통합 음량을 측정할 수 없어 파일의 재생 음량으로 비교합니다.':'A/B를 같은 음량으로 맞춰 비교합니다.';
  $('mute').setAttribute('aria-pressed',String(player.muted));
  $('mute').setAttribute('aria-label',player.muted?'음소거 해제':'음소거');
  iconIn($('mute'),player.muted || !player.volume?'muted':'volume');
  $('volume').style.setProperty('--fill',Math.round(player.volume*100)+'%');
  $('seek').disabled=loading || !player.original;
  $('total').textContent=timestamp(track?.duration || 0);
  refreshComparison();
  $('export-mp3').disabled=$('export').disabled=!canExport();
  $('export').lastElementChild.textContent=savingFormat==='wav'?'WAV 준비 중…':track?.stemPair?'합본 WAV 저장':'WAV 저장';
  $('export-mp3').lastElementChild.textContent=savingFormat==='mp3'?'MP3 준비 중…':'MP3 저장';
  pairedStems.refresh();
  folderBatch.refresh();
  presetControls.refresh();
  $('split').disabled=loading || !track || !!stemRequest || !!stemLinks;
  if(frame) cancelAnimationFrame(frame);
  animate();
}
function releaseTrack() {
  appliedRange=selectedRange=null;
  scopeRegion=false;
  selection.reset(false,null);
  if(activeRender) activeRender.controller.abort();
  activeRender=null;
  if(stemRequest) stemRequest.abort();
  stemRequest=null; stemLinks=null;
  clearTimeout(renderTimer);
  player.clear();
  track=null; trackFile=null; master=null; renderedKey=''; renderFailed=false;
  repairEnabled=false;preferred='original';
  setRecipe({});wavePeaks={};
  cache.clear();
  for(const part of ['vocals','instrumental']) {
    const audio=$(part+'-audio'); audio.pause(); audio.removeAttribute('src'); audio.load();
    $(part+'-save').hidden=true; $(part+'-save').removeAttribute('href');
  }
  $('stem-status').textContent='현재 트랙의 원본에서 보컬과 반주 WAV를 추출합니다.';
  $('split').lastChild.textContent='스템 분리 시작';
}
function showEmptyTrack() {
  $('track-title').textContent='음원을 여기에 놓거나 ‘음원 열기’를 누르세요';
  $('track-title').title='';$('source-tag').textContent='음원 없음';$('track-spec').textContent='';
  $('ruler').replaceChildren();
  renderStatus('음원을 열면 저장할 수 있습니다');
  drawFilters();refreshTransport();
}
function showStems(links) {
  stemLinks=links;
  for(const part of ['vocals','instrumental']) {
    $(part+'-audio').src=links[part];
    const a=$(part+'-save'); a.href=links[part]; a.download=track.name+'-'+part+'.wav'; a.hidden=false;
  }
  $('split').lastChild.textContent=track.stemPair?'두 스템 불러옴':'분리 완료';
  $('stem-status').textContent=track.stemPair?'불러온 보컬과 반주 원본입니다. 스튜디오에서 보컬을 보정하고 합본을 들을 수 있습니다.':'보컬과 반주를 각각 들어보거나 WAV로 저장하세요.';
}
function replaceTrack(info,buffer,settings) {
  releaseTrack();
  track=info;
  wavePeaks={original:envelope(buffer)};
  player.original=buffer; player.originalLevel=info.metrics.lufs;
  $('track-title').textContent=info.name;
  $('track-title').title=info.name;
  $('source-tag').textContent=info.stemPair?'보컬 보정 · 반주와 함께 재생':info.example?'예제 트랙':'내 음원';
  const rate=Number((info.rate/1000).toFixed(2))+' kHz';
  $('track-spec').textContent=[info.format,rate,info.channels===2?'STEREO':'MONO'].join('  /  ');
  $('ruler').replaceChildren(...Array.from({length:5},(_,i)=>{
    const el=document.createElement('span');el.textContent=timestamp(info.duration*i/4);return el;
  }));
  if(info.hasStems) showStems({vocals:base(info.id)+'/stems/vocals',instrumental:base(info.id)+'/stems/instrumental'});
  setRecipe(settings || {});
  revealLab();
  appliedRange=selectedRange=settings?.region || null;
  scopeRegion=!!selectedRange;
  selection.reset(true,selectedRange);
  if(selectedRange) player.setRegion(selectedRange);
  repairEnabled=!!(settings || info.recommended)?.repair && repairKinds.includes(info.analysis?.kind);
  preferred=hasProcessing()?'processed':'original';
}
function selectRange(range) {
  if(!track || loading) return;
  selectedRange=range;
  if(!range) scopeRegion=false;
  selection.reset(true,range);
  player.setRegion(range);
  message('');
  // Moving the selection moves a region-only correction with it.
  if(keyOf(appliedRange)!==keyOf(scopeRegion ? range : null)) changed({immediate:true});
}
function setScope(region) {
  if(!track || loading || region===scopeRegion || (region && !selectedRange)) return;
  scopeRegion=region;
  changed({immediate:true});
}
// Low shelf, width and bit depth can run in the browser while the server
// renders the same recipe, so sliders are audible without waiting.
function auditionLive(settings) {
  const live=!!track && !track.stemPair && !settings.region && !settings.repair && !settings.vocal && !settings.lufs &&
    (settings.bits>0 || liveKeys.some(key=>settings[key]>0)) &&
    !filters.some(f=>!liveKeys.includes(f.key) && settings[f.key]>0);
  if(live) player.setAudition(settings).catch(()=>{});
  else if(player.audition) player.setAudition(null);
}
async function loadTrack(url,options={},name='예제 음원',{version=null,historyId=null,file=null,onRegistered}={}) {
  const serial=++loadSerial;
  loadRequest?.abort();
  loadRequest=new AbortController();
  const signal=loadRequest.signal;
  requestedTrackName=name;
  requestedTrackId=historyId;
  requestedVersion=version;
  loading=true;
  selection.reset(false,null);
  if(player.playing || player.pendingStart) player.pause();
  drawFilters(); refreshTransport();
  renderStatus('음원을 준비하는 중…','음원 준비 중'); message('');
  try {
    const info=await (await request(url,{...options,signal})).json();
    onRegistered?.(info.id);
    if(serial!==loadSerial) return false;
    requestedTrackId=info.id;
    const audio=async path=>(await request(path,{signal})).blob();
    const [decoded,saved]=await Promise.all([
      audio(base(info.id)+'/audio').then(blob=>player.decode(blob)),
      version?request('/api/studio/history/'+info.id+'/versions/'+version.id,{signal})
        .then(async response=>({blob:await response.blob(),name:exportName(response)})):null
    ]);
    const processed=saved?await player.decode(saved.blob):null;
    if(serial!==loadSerial) return false;
    replaceTrack(info,decoded,version?.recipe);
    trackFile=file;
    requestedTrackId=null;requestedVersion=null;
    engine(true);
    loading=false;
    drawFilters(); refreshTransport();
    if(saved) {
      const key=keyOf(recipe());
      publish(key,remember(key,saved.blob,processed,version.stats,version.id,saved.name));
    } else queueRender(true);
    return true;
  } catch(err) {
    if(serial!==loadSerial || err.name==='AbortError') return false;
    requestedTrackId=null;requestedVersion=null;
    loading=false;
    const reason=err.message || '음원을 불러오지 못했습니다.';
    selection.reset(!!track,selectedRange);
    message(reason+(track?' 현재 음원은 ‘'+track.name+'’입니다.':''));
    if(ready()) showMaster();
    else renderStatus('음원을 다시 열어 주세요');
    drawFilters(); refreshTransport();
    if(track && !ready()) queueRender(true);
    return false;
  }
}
function publish(key,result) {
  renderFailed=false;
  renderedKey=key; master=result;
  showMaster();
  wavePeaks.processed=result.wave;
  player.setRendered(result.buffer,result.stats.lufs,preferred,result.stats.ceilingGain,result.signalChanged,result.stats.regionLevels);
  libraryUI.refresh();
}
function remember(key,blob,buffer,stats,version,name) {
  const result={blob,buffer,stats,version,name,wave:envelope(buffer),signalChanged:hasSignalChange(player.original,buffer,stats.ceilingGain)};
  if(blob.size<16000000) {
    if(cache.size>=2) cache.delete(cache.keys().next().value);
    cache.set(key,result);
  }
  return result;
}
function queueRender(immediate=false) {
  clearTimeout(renderTimer);
  if(!track || loading) return;
  if(renderFailed) message('');
  renderFailed=false;
  const key=keyOf(recipe());
  if(cache.has(key)) {publish(key,cache.get(key));return}
  if(key===renderedKey && master) {publish(key,master);return}
  const usesModel=state.restore.enabled || (repairEnabled && track.analysis?.kind==='band');
  if(vocalEnhance) renderStatus('보컬을 분리해 AI로 보정하는 중… 처음에는 1~3분 걸립니다.','AI 보컬 보정 중');
  else if(usesModel) renderStatus('AI 복원을 적용하는 중… 시간이 걸릴 수 있습니다.','AI 복원 중');
  else renderStatus(hasProcessing()?'보정본을 만드는 중…':'저장할 파일을 준비하는 중…',hasProcessing()?'보정 적용 중':'준비 중');
  if(player.mode!=='original' && !player.audition) player.setMode('original');
  else refreshTransport();
  if(activeRender && (activeRender.recipe.restore || (activeRender.recipe.repair && track.analysis?.kind==='band')) && !usesModel) {
    activeRender.controller.abort(); activeRender=null;
  }
  renderTimer=setTimeout(renderLatest,immediate?0:160);
}
function changed({immediate=false}={}) {
  appliedRange=scopeRegion ? selectedRange : null;
  const settings=recipe();
  preferred=hasProcessing(settings)?'processed':'original';
  drawFilters();
  auditionLive(settings);
  queueRender(immediate);
}
async function fetchMaster(id,settings,signal) {
  const res=await request(base(id)+'/render',{method:'POST',headers:{'Content-Type':'application/json'},body:keyOf(settings),signal});
  return {stats:JSON.parse(res.headers.get('X-Audio-Metrics')),blob:await res.blob(),version:res.headers.get('X-Studio-Version'),name:exportName(res)};
}
async function renderLatest() {
  if(!track || loading || activeRender) return;
  const selected=recipe(), key=keyOf(selected), id=track.id;
  if(key===renderedKey && master) return;
  if(cache.has(key)) {publish(key,cache.get(key));return}
  const controller=new AbortController();
  const run={recipe:selected,controller};
  activeRender=run;
  try {
    const {stats,blob,version,name}=await fetchMaster(id,selected,controller.signal);
    if(controller.signal.aborted || track?.id!==id) return;
    // Keep a bypass export, but never monitor an unprocessed encode as B.
    const buffer=hasProcessing(selected) ? await player.decode(blob) : null;
    if(controller.signal.aborted || track?.id!==id) return;
    const result=remember(key,blob,buffer,stats,version,name);
    if(!loading && key===keyOf(recipe())) publish(key,result);
  } catch(err) {
    if(err.name!=='AbortError' && !loading && track?.id===id && key===keyOf(recipe())) {
      renderFailed=true;
      if(player.audition) player.setAudition(null);
      renderStatus(hasProcessing(selected)?'적용 실패 · B를 눌러 다시 시도하세요.':'저장 준비 실패 · 음원을 다시 열어 주세요.');
      message(err.message); refreshTransport();
    }
  } finally {
    if(activeRender===run) {
      activeRender=null;
      if(track?.id===id && key!==keyOf(recipe())) queueRender(true);
    }
  }
}
function selectFile(file,onRegistered) {
  if(!file) return;
  const error=audioFileError(file);
  if(error) {message(error);return}
  return loadTrack('/api/studio/tracks',uploadOptions(file),file.name,{file,onRegistered});
}
function downloadMaster(blob,name,format) {
  const url=URL.createObjectURL(blob);
  const a=document.createElement('a');
  a.href=url; a.download=name+'.'+format;
  document.body.append(a); a.click(); a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),60000);
}
async function archivedVersion(id,settings,result) {
  if(result.version) return result.version;
  const response=await request(base(id)+'/render?archive_only=true',{
    method:'POST',headers:{'Content-Type':'application/json'},body:keyOf(settings)
  });
  result.version=response.headers.get('X-Studio-Version');
  if(!result.version) throw new Error('저장된 보정본의 버전을 확인할 수 없습니다.');
  libraryUI.refresh();
  return result.version;
}
async function saveMaster(format) {
  if(!canExport()) return;
  const {id,name}=track, settings=recipe(), result=master;
  savingFormat=format;
  refreshTransport();
  try {
    const fileName=result.name || name.replace(/[\\/:*?"<>|]/g,'-');
    if(format==='wav') {
      downloadMaster(result.blob,fileName,'wav');
      try { await archivedVersion(id,settings,result); }
      catch(err) { message('WAV 다운로드를 시작했지만 히스토리에 저장하지 못했습니다. '+err.message); }
      return;
    }
    const version=await archivedVersion(id,settings,result);
    const response=await request('/api/studio/history/'+id+'/versions/'+version+'?format=mp3');
    if(response.headers.get('Content-Type')?.split(';')[0]!=='audio/mpeg') throw new Error('MP3 응답 형식을 확인할 수 없습니다.');
    downloadMaster(await response.blob(),exportName(response) || fileName,'mp3');
  } catch(err) {
    message('‘'+name+'’ '+format.toUpperCase()+'를 저장하지 못했습니다. '+err.message);
  } finally {
    savingFormat='';
    refreshTransport();
  }
}
async function splitTrack() {
  if(!track || stemRequest || stemLinks) return;
  const id=track.id, controller=new AbortController();
  stemRequest=controller;
  $('stem-status').textContent='BS-RoFormer가 보컬과 반주를 분리하고 있습니다…';
  $('split').lastChild.textContent='분리 중…'; refreshTransport(); message('');
  try {
    const links=await (await request(base(id)+'/stems',{method:'POST',signal:controller.signal})).json();
    if(track?.id!==id || controller.signal.aborted) return;
    showStems(links);libraryUI.refresh();
  } catch(err) {
    if(controller.signal.aborted || track?.id!==id) return;
    message(err.message); $('stem-status').textContent='분리를 다시 시도할 수 있습니다.';
    $('split').lastChild.textContent='스템 분리 시작';
  } finally {
    if(stemRequest===controller) stemRequest=null;
    refreshTransport();
  }
}
function page() {
  if(location.hash==='#history') libraryUI.open();
  const stems=location.hash==='#stems';
  if(stems && player.region && !selectedRange) player.setRegion(null);
  $('studio-view').hidden=stems; $('stems-view').hidden=!stems;
  document.title=(stems?'스템':'스튜디오')+' · AIsoundFix';
  for(const a of all('[data-view]')) {
    const active=(a.dataset.view==='stems')===stems;
    a.classList.toggle('active',active);
    if(active) a.setAttribute('aria-current','page'); else a.removeAttribute('aria-current');
  }
  if(stems && player.original){preferred='original';player.setMode('original')}
  if(!stems) for(const part of ['vocals','instrumental']) $(part+'-audio').pause();
  if(location.hash==='#lab') {$('fx-lab-group').open=true;$('fx-lab-group').scrollIntoView({block:'nearest'})}
  drawFilters(); refreshTransport();
}
async function togglePlay() {
  for(const part of ['vocals','instrumental']) $(part+'-audio').pause();
  try {await player.toggle()} catch {message('브라우저가 음원을 재생하지 못했습니다. 재생 버튼을 다시 눌러주세요.')}
}
function chooseMode(mode) {
  if(loading || !player.original || document.querySelector('[data-mode="'+mode+'"]').disabled) return;
  const stem=playingStem();
  if(stem) {
    const position=stem.currentTime;
    stem.pause();
    player.seek(position);
    togglePlay();
  }
  preferred=mode;
  if(mode==='processed' && !ready() && (renderFailed || !player.audition)) {
    if(renderFailed) queueRender(true);
    else refreshTransport();
    return;
  }
  player.setMode(mode);
}
function enableRepair(enabled) {
  repairEnabled=enabled;
  if(enabled && track.analysis?.kind==='band') state.restore.enabled=false;
  if(!enabled && player.region && !selectedRange) player.setRegion(null);
}
function applyPreset(settings) {
  if(!track || loading) throw new Error('음원을 먼저 열어 주세요.');
  scopeRegion=false;
  if(selectedRange || player.region) {
    selectedRange=null;
    selection.reset(true,null);
    player.setRegion(null);
  }
  message('');
  setRecipe(settings);
  revealLab();
  enableRepair(!!settings.repair && repairKinds.includes(track.analysis?.kind));
  changed({immediate:true});
  const skipped=[];
  if(settings.width && !state.width.enabled) skipped.push('입체감');
  if(settings.repair && !repairEnabled) skipped.push('자동 복원');
  if(settings.restore && !state.restore.enabled) skipped.push('AI 압축 복원');
  return skipped.length ? '이 곡에서 생략한 효과 · '+skipped.join(', ') : '';
}
// Loops the passage where the automatic repair changes the most.
function listenToRepair() {
  if(!track || loading || selectedRange) return;
  if(player.region) {player.setRegion(null);return}
  const preview=track.analysis?.preview;
  if(!preview) return;
  if(!repairEnabled) {enableRepair(true);changed({immediate:true})}
  preferred='processed';
  player.setRegion(preview);
  if(ready()) player.setMode('processed');
  if(!player.playing && !player.pendingStart) togglePlay();
}

function historyRemoved(ids,settings) {
  const optional=['bits','dither','fullness','vocal','lufs'];
  const matches=other=>!!other && keyOf(settings.region || null)===keyOf(other.region || null)
    && optional.every(key=>(settings[key] || 0)===(other[key] || 0))
    && Object.keys(settings).every(key=>key==='region' || optional.includes(key) || settings[key]===other[key]);
  const pending=loading && ids.includes(requestedTrackId) && (!settings || matches(requestedVersion?.recipe));
  if(pending) {
    loadSerial++;loadRequest?.abort();loading=false;requestedTrackId=null;requestedVersion=null;requestedTrackName='';
  }
  if(!track || !ids.includes(track.id)) {
    if(pending) {
      if(track) {drawFilters();queueRender(true)} else showEmptyTrack();
    }
    return;
  }
  cache.clear();
  if(settings) {
    if(renderedKey && matches(JSON.parse(renderedKey))) {master=null;renderedKey=''}
    if(!matches(recipe())) return;
    clearTimeout(renderTimer);activeRender?.controller.abort();activeRender=null;
    player.pause();player.setRegion(null);
    appliedRange=selectedRange=null;scopeRegion=false;selection.reset(true,null);
    setRecipe({});repairEnabled=false;preferred='original';master=null;renderedKey='';
    player.setRendered(null,null,'original');drawFilters();queueRender(true);
  } else {
    releaseTrack();
    if(!loading) requestedTrackName='';
    showEmptyTrack();
  }
}
const libraryUI=setupHistory({
  request,removed:historyRemoved,describeRecipe,
  async openTrack(row,version) {
    const opened=await loadTrack('/api/studio/history/'+row.id+'/open',{method:'POST'},row.name,{version,historyId:row.id});
    if(opened && location.hash!=='#studio') location.hash='#studio';
    return opened;
  }
});
const pairedStems=setupStemPair({loadTrack,request,message,getTrack:()=>track,recipe});
const getStudio=()=>({track,file:trackFile,loading,trial:false,trialReady:false,ready:ready(),recipe:recipe()});
const presetControls=setupPresetControls({getStudio,applyRecipe:applyPreset,describeRecipe});
const folderBatch=setupBatch({
  request, getStudio, historyChanged:()=>libraryUI.refresh(),
  async openSample(row) {
    if(row.id) {
      return loadTrack('/api/studio/history/'+row.id+'/open',{method:'POST'},row.file.name,{file:row.file,historyId:row.id});
    }
    return selectFile(row.file,id=>{row.id=id});
  }
});
buildFilters(); paintIcons(); page();
document.querySelector('.skip').onclick=e=>{e.preventDefault();$('main').focus()};
$('upload').onclick=()=>$('file-input').click();
$('file-input').onchange=e=>{selectFile(e.target.files[0]);e.target.value=''};
$('play').onclick=togglePlay;
$('loop').onclick=()=>{if(selectedRange && !player.region) player.setRegion(selectedRange); else player.changeLoop()};
$('seek').oninput=e=>player.seek(player.duration*Number(e.target.value)/1000);
$('match').onclick=()=>{player.levelMatch=!player.levelMatch;player.setMode(player.mode)};
$('mute').onclick=()=>{player.muted=!player.muted;player.updateVolume();refreshTransport()};
$('volume').oninput=e=>{player.volume=Number(e.target.value)/100;player.muted=false;player.updateVolume();refreshTransport()};
for(const b of all('[data-mode]')) b.onclick=()=>chooseMode(b.dataset.mode);
for(const b of all('[data-scope]')) b.onclick=()=>setScope(b.dataset.scope==='region');
$('recommend').onclick=listenToRepair;
$('tone-preset').onclick=()=>{
  if(!track || loading) return;
  const note=applyPreset(recommended);
  if(note) message(note);
};
$('repair-toggle').onclick=()=>{if(track && !loading){enableRepair(!repairEnabled);changed()}};
$('reset').onclick=()=>{
  if(!track || loading) return;
  const target=loudnessTarget; // An output choice in the save bar, not an effect.
  enableRepair(false);setRecipe({});loudnessTarget=target;changed();
};
$('fx-lab-group').ontoggle=drawFilters;
$('export').onclick=()=>saveMaster('wav');
$('export-mp3').onclick=()=>saveMaster('mp3');
$('split').onclick=splitTrack;
$('notice').querySelector('button').onclick=()=>message('');
for(const part of ['vocals','instrumental']) {
  $(part+'-audio').onplay=()=>{
    if(player.playing || player.pendingStart) player.pause();
    $(part==='vocals'?'instrumental-audio':'vocals-audio').pause();
    refreshTransport();
  };
  $(part+'-audio').onpause=refreshComparison;
}
for(const el of all('[data-open]')) el.onclick=()=>$(el.dataset.open).showModal();
for(const el of all('[data-close]')) el.onclick=()=>el.closest('dialog').close();
for(const dialog of all('dialog')) dialog.onclick=e=>{if(e.target===dialog) dialog.close()};
for(const el of all('[data-example]')) el.onclick=()=>{$('examples').close();loadTrack('/api/studio/examples/'+el.dataset.example,{},el.querySelector('b').textContent)};
window.addEventListener('hashchange',page);
document.addEventListener('keydown',e=>{
  if(e.repeat || e.altKey || e.ctrlKey || e.metaKey || document.querySelector('dialog[open]') || e.target.closest('input,textarea,select,[contenteditable="true"]')) return;
  if(e.code==='Space' && !e.target.closest('button,a,summary') && player.original){e.preventDefault();togglePlay()}
  if(e.code==='KeyA') chooseMode('original');
  if(e.code==='KeyB') chooseMode('processed');
});
let dragDepth=0;
window.addEventListener('dragenter',e=>{if(Array.from(e.dataTransfer.types).includes('Files')){dragDepth++;$('drop-overlay').hidden=$('stem-pair-form').contains(e.target);e.preventDefault()}});
window.addEventListener('dragover',e=>{if(Array.from(e.dataTransfer.types).includes('Files'))e.preventDefault()});
window.addEventListener('dragleave',()=>{dragDepth=Math.max(0,dragDepth-1);if(!dragDepth)$('drop-overlay').hidden=true});
window.addEventListener('drop',e=>{
  e.preventDefault();dragDepth=0;$('drop-overlay').hidden=true;
  if(!pairedStems.acceptDrop(e.target,e.dataTransfer.files)) selectFile(e.dataTransfer.files[0]);
});
const resize=new ResizeObserver(()=>{drawTimeline();drawFilters()});
resize.observe($('waveform')); resize.observe($('fx-main')); resize.observe($('fx-lab'));
request('/api/studio/health').then(()=>engine(true)).catch(()=>engine(false));
const requestedExample=new URLSearchParams(location.search).get('example');
const exampleKey=['midnight','compressed','clipped'].includes(requestedExample)?requestedExample:'library';
if(location.hash==='#history') showEmptyTrack();
else loadTrack('/api/studio/examples/'+exampleKey);

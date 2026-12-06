import {createPresetStore} from './studio-presets.js?v=20261207-master';

export function setupPresetControls({getStudio,applyRecipe,describeRecipe}) {
  const byId=id=>document.getElementById(id);
  const store=createPresetStore();
  const dialog=byId('presets'), form=byId('preset-form');
  const name=byId('preset-name'), list=byId('preset-list');
  const save=byId('preset-save'), apply=byId('preset-apply'), update=byId('preset-update'), remove=byId('preset-delete');
  const state=byId('preset-state'), current=byId('preset-current'), summary=byId('preset-summary'), status=byId('preset-status');
  let entries=[], readable=false;

  function selected() {return entries[list.selectedIndex];}
  function settingsToSave(studio) {return studio.trial ? studio.previewRecipe : studio.recipe;}
  function report(message='',error=false) {
    status.textContent=message;
    status.dataset.error=String(error);
  }
  function refresh() {
    if(!dialog.open) return;
    const studio=getStudio(), item=selected();
    const settings=settingsToSave(studio);
    let blocked='';
    if(studio.loading) blocked='음원을 불러오는 중입니다.';
    else if(!studio.track) blocked='설정을 저장하거나 적용하려면 음원을 먼저 여세요.';
    else if(studio.trial && (!studio.trialReady || !settings)) blocked='미리듣기가 준비되면 이 설정을 저장할 수 있습니다.';
    const note=blocked || (studio.trial?'다른 설정을 불러오려면 먼저 미리듣기를 적용하거나 취소하세요.':'');
    state.hidden=!note;
    if(state.textContent!==note) state.textContent=note;
    name.disabled=!!blocked || !readable;
    save.disabled=name.disabled || !name.value.trim();
    save.textContent=studio.trial?'미리듣기 설정 저장':'현재 설정 저장';
    update.disabled=!!blocked || !item;
    update.textContent=studio.trial?'미리듣기 설정으로 덮어쓰기':'현재 설정으로 덮어쓰기';
    apply.disabled=!!studio.trial || update.disabled || !item?.recipe;
    remove.disabled=list.disabled=!item;
    const effects=studio.track && !studio.loading && settings ? describeRecipe({...settings,region:null}) : '';
    const currentText=effects?(studio.trial?'미리듣기 효과 · ':'현재 효과 · ')+effects:'';
    if(current.textContent!==currentText) current.textContent=currentText;
    const selectionText=item?.error || (item?.recipe ? describeRecipe(item.recipe) : '');
    if(summary.textContent!==selectionText) summary.textContent=selectionText;
  }
  function reload(preferred=list.value) {
    try {
      entries=store.list();
      readable=true;
    } catch(error) {
      entries=[];
      readable=false;
      report(error.message,true);
    }
    list.replaceChildren();
    for(const item of entries) list.add(new Option(item.name,item.name));
    if(entries.some(item=>item.name===preferred)) list.value=preferred;
    if(!entries.length) list.add(new Option(readable?'저장한 설정이 없습니다.':'설정 목록을 읽을 수 없습니다.',''));
    refresh();
  }
  function write(overwrite) {
    refresh();
    if(overwrite ? update.disabled : save.disabled) return;
    try {
      const saved=store.save(overwrite?list.value:name.value,settingsToSave(getStudio()),{overwrite});
      if(!overwrite) name.value='';
      report('‘'+saved.name+'’ 설정을 '+(overwrite?'갱신했습니다.':'저장했습니다.'));
      reload(saved.name);
    } catch(error) {
      report(error.message,true);
      reload(error.code==='duplicate' ? name.value.trim().normalize('NFC') : list.value);
    }
  }

  byId('preset-open').onclick=()=>{
    report();
    dialog.showModal();
    reload();
    if(entries.length) list.focus();
    else if(!name.disabled) name.focus();
  };
  name.oninput=refresh;
  list.onchange=()=>{report();refresh();};
  form.onsubmit=event=>{event.preventDefault();write(false);};
  update.onclick=()=>write(true);
  apply.onclick=()=>{
    const requested=list.value;
    reload(requested);
    if(!readable) return;
    if(list.value!==requested) {report('선택한 설정이 이미 삭제되었습니다.',true);return;}
    if(apply.disabled) return;
    try {
      const note=applyRecipe(selected().recipe);
      report('‘'+requested+'’ 설정을 현재 곡에 적용했습니다.'+(note?' '+note:''));
    } catch(error) {report(error.message,true);}
  };
  remove.onclick=()=>{
    const item=selected();
    if(!item || !window.confirm('‘'+item.name+'’ 설정을 삭제할까요?')) return;
    try {
      store.remove(item.name);
      report('‘'+item.name+'’ 설정을 삭제했습니다.');
    } catch(error) {report(error.message,true);}
    reload();
    if(!list.disabled) list.focus();
    else if(!name.disabled) name.focus();
  };
  window.addEventListener('storage',event=>{
    if(dialog.open && (!event.key || event.key.startsWith('aisoundfix:preset:v1:'))) reload();
  });
  return {refresh};
}

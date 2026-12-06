const prefix = 'aisoundfix:preset:v1:';
const levels = ['clarity', 'deess', 'width', 'restore', 'velvet', 'bass', 'rhythm', 'fullness'];

function cleanName(value) {
  const name = typeof value === 'string' ? value.trim().normalize('NFC') : '';
  if (!name) throw new Error('설정 이름을 입력하세요.');
  return name;
}

function portableRecipe(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('보정 설정을 확인하세요.');
  for (const flag of ['repair', 'dither', 'vocal']) {
    if (input[flag] !== undefined && typeof input[flag] !== 'boolean') throw new Error('보정 설정을 확인하세요.');
  }
  const recipe = {repair: input.repair === true};
  for (const key of levels) {
    const level = input[key] ?? 0;
    if (!Number.isInteger(level) || level < 0 || level > 100) throw new Error('효과 강도는 0에서 100 사이의 정수여야 합니다.');
    if (level || key !== 'fullness') recipe[key] = level;
  }
  const bits = input.bits ?? 0;
  if (![0, 8, 12, 16, 24].includes(bits)) throw new Error('양자화 비트 깊이를 확인하세요.');
  if (bits) {
    recipe.bits = bits;
    if (input.dither) recipe.dither = true;
  }
  // Like fullness, these are stored only when on, so older presets stay equal.
  if (input.vocal) recipe.vocal = true;
  const lufs = input.lufs ?? 0;
  if (![0, -9, -11, -14, -16, -23].includes(lufs)) throw new Error('목표 음량을 확인하세요.');
  if (lufs) recipe.lufs = lufs;
  return recipe;
}

export function createPresetStore(storage) {
  // Read localStorage lazily. In restricted browsing contexts even its getter can throw.
  function access(action) {
    try { return action(storage ?? globalThis.localStorage); }
    catch (error) {
      const message = error.name === 'QuotaExceededError'
        ? '브라우저 저장 공간이 부족합니다. 저장한 설정을 정리한 뒤 다시 시도하세요.'
        : '이 브라우저의 설정 저장소에 접근할 수 없습니다.';
      throw new Error(message, {cause:error});
    }
  }
  return {
    list() {
      const entries = access(db => {
        const items = [];
        for (let i = 0; i < db.length; i++) {
          const key = db.key(i);
          if (key?.startsWith(prefix)) {
            const raw = db.getItem(key);
            if (raw !== null) items.push([key.slice(prefix.length), raw]);
          }
        }
        return items;
      });
      return entries.map(([name, raw]) => {
        try { return {name, recipe:portableRecipe(JSON.parse(raw))}; }
        catch { return {name, recipe:null, error:'‘' + name + '’ 설정을 읽을 수 없습니다.'}; }
      }).sort((a, b) => a.name.localeCompare(b.name, 'ko'));
    },
    save(value, input, {overwrite = false} = {}) {
      const name = cleanName(value), key = prefix + name;
      const recipe = portableRecipe(input);
      const conflict = access(db => {
        const exists = db.getItem(key) !== null;
        if (exists && !overwrite) return 'duplicate';
        if (!exists && overwrite) return 'missing';
        db.setItem(key, JSON.stringify(recipe));
      });
      if (conflict) {
        const error = new Error(conflict === 'duplicate' ? '같은 이름으로 저장한 설정이 있습니다.' : '저장한 설정이 이미 삭제되었습니다.');
        error.code = conflict;
        throw error;
      }
      return {name, recipe};
    },
    remove(value) {
      const key = prefix + cleanName(value);
      access(db => db.removeItem(key));
    }
  };
}

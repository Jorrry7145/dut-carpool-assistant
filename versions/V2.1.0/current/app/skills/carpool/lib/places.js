



export const SCHOOL = '大连理工大学（盘锦校区）';
export const SCHOOL_ALIASES = ['学校', '大工', '盘锦校区', '校区', '理工大学', '大连理工', '大工盘锦', '大工盘锦校区',

  '南门', '北门', '东门', '西门', '校门', '正门', '学校南门', '学校北门', '学校东门', '学校西门',
  '大工南门', '大工北门', '大工东门', '大工西门', '校区南门', '校区北门', '校区东门', '校区西门'];


export const PLACES = [
  '营口东站', '营口站', '兰旗机场', '营口万达', '营口中心医院', '营口西市通惠医院', '营口西炮台',
  '营口老街', '营口博物馆', '营口白家烧烤', '营口王记骨头馆', '营口金刚山烤肉',
  '营口全都有超市', '盼盼路客运站', '红海滩', '金帛滩',
  '盘锦万达', '盘锦站', '盘锦北站', '鲅鱼圈站', '盖州西站', '大石桥火车站',
  '沈阳北站', '沈阳桃仙国际机场', '大连周水子国际机场', '锦州湾机场', '鞍山腾鳌机场',

  '营口犇犇捞', '营口市民服务中心', '营口香水湾', '盘锦人民医院', '盖州北海',
  '鞍山', '沈阳', '大连'
];


const ALIASES = {
  '全都友': '营口全都有超市', '全都有': '营口全都有超市',
  '犇犇捞': '营口犇犇捞', '犇犇捞火锅': '营口犇犇捞',
  '白家烤肉': '营口白家烧烤', '白家': '营口白家烧烤', '白家烧烤': '营口白家烧烤',
  '市医院': '营口中心医院', '营口市医院': '营口中心医院', '中心医院': '营口中心医院',
  '市民服务中心': '营口市民服务中心', '香水湾': '营口香水湾',
  '盘锦人民': '盘锦人民医院', '盘锦市人民医院': '盘锦人民医院',
  '盖州北海': '盖州北海', '北海': '盖州北海',
  '鲅鱼圈': '鲅鱼圈站', '鲅鱼圈区': '鲅鱼圈站',
  '盘锦北': '盘锦北站', '沈阳北': '沈阳北站', '盘锦火车站': '盘锦站',
  '东站': '营口东站', '营口东': '营口东站', '营口火车站': '营口站', '火车站': '营口站',
  '盼盼路': '盼盼路客运站', '营口客运站': '盼盼路客运站',
  '大石桥': '大石桥火车站', '大石桥站': '大石桥火车站', '大石桥火车站站': '大石桥火车站',
  '鞍山': '鞍山', '沈阳': '沈阳', '大连': '大连',
  '万达': '营口万达', '营口万达附近': '营口万达',
  '蓝旗': '兰旗机场', '兰旗': '兰旗机场', '蓝旗机场': '兰旗机场',
  '营口兰旗机场': '兰旗机场', '营口蓝旗机场': '兰旗机场', '营口机场': '兰旗机场',
  '西炮台': '营口西炮台', '老街': '营口老街',
  '通惠医院': '营口西市通惠医院', '西市通惠': '营口西市通惠医院', '通惠': '营口西市通惠医院',
  '通会医院': '营口西市通惠医院', '惠通医院': '营口西市通惠医院', '惠通': '营口西市通惠医院',
  '盘绵万达': '盘锦万达', '盘棉万达': '盘锦万达',
  '营口通惠医院': '营口西市通惠医院', '西市医院': '营口西市通惠医院', '营口通惠': '营口西市通惠医院',
  '博物馆': '营口博物馆', '骨头馆': '营口王记骨头馆', '金刚山': '营口金刚山烤肉',
  '盖州西': '盖州西站', '桃仙机场': '沈阳桃仙国际机场', '桃仙': '沈阳桃仙国际机场',
  '沈阳机场': '沈阳桃仙国际机场', '沈阳国际机场': '沈阳桃仙国际机场', '沈阳桃仙': '沈阳桃仙国际机场',
  '周水子机场': '大连周水子国际机场', '周水子': '大连周水子国际机场',
  '锦州湾': '锦州湾机场', '腾鳌机场': '鞍山腾鳌机场', '腾鳌': '鞍山腾鳌机场'
};


const SCHOOL_FULL_NAMES = new Set([
  '大连理工大学盘锦校区', '大连理工盘锦校区', '大连理工大学', '大连理工'
]);
const SCHOOL_GATE_RE = /^(?:(?:大连理工大学|大连理工|大工|学校|校区|盘锦校区)?(?:盘锦校区)?(?:南门|北门|东门|西门|校门|正门))$/;

export function normalizePlace(input) {
  if (!input) return null;



  let s = String(input).trim().replace(/\s+/g, '')
    .replace(/^(?:去|到|从|往|在)/, '');
  for (let i = 0; i < 3; i++) {
    const next = s.replace(/(?:附近|周边|旁边|周围)$/, '');
    if (next === s) break;
    s = next;
  }
  if (!s) return null;
  const schoolKey = s.replace(/[()（）]/g, '');
  if (SCHOOL_FULL_NAMES.has(schoolKey) || SCHOOL_ALIASES.includes(schoolKey) || SCHOOL_GATE_RE.test(schoolKey)) return SCHOOL;
  if (s.includes('周水子') || /大连(?:国际)?机场/.test(s)) return '大连周水子国际机场';
  if (s.includes('桃仙') || /沈阳(?:国际)?机场/.test(s)) return '沈阳桃仙国际机场';
  if (PLACES.includes(s)) return s;
  if (ALIASES[s]) return ALIASES[s];

  for (const p of PLACES) {
    if (s.length > p.length && s.includes(p)) return p;
  }



  const stripped = s.replace(/(?:火车)?站$/, '');
  if (stripped && stripped !== s) {
    if (SCHOOL_ALIASES.includes(stripped) || stripped === SCHOOL) return SCHOOL;
    if (PLACES.includes(stripped)) return stripped;
    if (ALIASES[stripped]) return ALIASES[stripped];
    for (const p of PLACES) {
      if (stripped.length > p.length && stripped.includes(p)) return p;
    }
  }
  return null;
}


const OUT_OF_LIAONING = ['北京', '上海', '天津', '重庆', '哈尔滨', '长春', '吉林', '青岛', '济南', '南京', '杭州', '广州', '深圳', '成都', '西安', '郑州', '石家庄', '太原', '呼和浩特'];
export function isOutOfLiaoning(input) {
  if (!input) return false;
  const s = String(input);
  return OUT_OF_LIAONING.some(c => s.includes(c));
}

export const PLACE_LIST_TEXT = PLACES.join('、');

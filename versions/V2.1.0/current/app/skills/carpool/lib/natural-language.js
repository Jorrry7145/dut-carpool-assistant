const CN_DIGITS = Object.freeze({ 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 俩: 2, 仨: 3, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 });
const NUMBER_SOURCE = String.raw`(?:\d{1,2}|[零〇一二两俩仨三四五六七八九十]{1,3})`;
const CLOCK_RE = new RegExp(`(${NUMBER_SOURCE})\\s*(?:[:：]\\s*(\\d{2})|[点時时]\\s*(半|${NUMBER_SOURCE})?\\s*分?)`, 'g');

export function parseChineseNumber(value) {
  const text = String(value ?? '').trim();
  if (/^\d+$/.test(text)) return Number(text);
  if (Object.hasOwn(CN_DIGITS, text)) return CN_DIGITS[text];
  if (/^[零〇][一二三四五六七八九]$/.test(text)) return CN_DIGITS[text[1]];
  if (text.includes('十')) {
    const [before, after] = text.split('十');
    const tens = before === '' ? 1 : CN_DIGITS[before];
    const ones = after === '' ? 0 : CN_DIGITS[after];
    if (Number.isInteger(tens) && Number.isInteger(ones)) return tens * 10 + ones;
  }
  return null;
}

const HYPHEN_PERIOD_HOURS = Object.freeze({
  凌晨: [0, 5], 早上: [6, 12], 早晨: [6, 12], 上午: [6, 12], 中午: [11, 13],
  下午: [13, 18], 傍晚: [13, 18], 晚上: [17, 23]
});

export function normalizeHyphenClocks(text) {
  return String(text || '').replace(
    /(?<![\d月./-])([01]?\d|2[0-3])\s*[-－—]\s*([0-5]\d)(?![\d号日月])/g,
    (match, hour, minute, offset, whole) => {
      const minuteNumber = Number(minute);
      const after = whole.slice(offset + match.length);
      if (minuteNumber > 23 || minute.startsWith('0') || /^分/.test(after)) return `${hour}:${minute}`;
      if (/^[点時时]/.test(after)) return match;
      const prefix = whole.slice(Math.max(0, offset - 16), offset);
      let period = /(凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|今晚|明晚|夜里|夜间|今早|明早)\s*$/.exec(prefix)?.[1] || null;
      if (/今晚|明晚|夜里|夜间/.test(period || '')) period = '晚上';
      if (/今早|明早/.test(period || '')) period = '早上';
      const short = /(?:\d{1,2}\s*[月./-]\s*\d{1,2}|明儿|今儿)\s*([早中晚])\s*$/.exec(prefix);
      if (short) period = ({ 早: '早上', 中: '中午', 晚: '晚上' })[short[1]];
      const bounds = HYPHEN_PERIOD_HOURS[period];
      if (bounds && (minuteNumber < bounds[0] || minuteNumber > bounds[1])) return `${hour}:${minute}`;
      return match;
    }
  );
}

export function naturalClocks(text) {
  const source = normalizeHyphenClocks(text)
    .replace(/([01]?\d|2[0-3])[.．](?=\s*(?:左右|前后|上下|浮动))/g, '$1点');
  const out = [];
  for (const match of source.matchAll(CLOCK_RE)) {
    const rawHour = parseChineseNumber(match[1]);
    const minute = match[2] !== undefined
      ? Number(match[2])
      : match[3] === '半' ? 30 : parseChineseNumber(match[3] || 0);
    if (!Number.isInteger(rawHour) || rawHour < 0 || rawHour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) continue;
    const prefix = source.slice(Math.max(0, match.index - 8), match.index);
    const shortPeriod = /(?:\d{1,2}\s*[月./-]\s*\d{1,2}|周[一二三四五六日天]|星期[一二三四五六日天]|礼拜[一二三四五六日天]|明儿|今儿)\s*([早中晚])\s*$/.exec(prefix);
    const hasPeriod = /上午|早上|早晨|凌晨|中午|下午|傍晚|晚上|今晚|明晚|夜里|夜间|今早|明早/.test(prefix) || Boolean(shortPeriod);
    let hour = rawHour;
    let dayOffset = 0;
    const nightPeriod = /晚上|今晚|明晚|夜里|夜间/.test(prefix) || shortPeriod?.[1] === '晚';
    const middayPeriod = /中午/.test(prefix) || shortPeriod?.[1] === '中';
    if ((/下午|傍晚/.test(prefix) || nightPeriod) && hour < 12) hour += 12;
    if (middayPeriod && hour < 11) hour += 12;
    if (nightPeriod && rawHour === 12) { hour = 0; dayOffset = 1; }
    if (/凌晨/.test(prefix) && hour === 12) hour = 0;
    out.push({
      hour, rawHour, minute, hasPeriod, dayOffset,
      style: match[2] !== undefined ? 'colon' : 'point',
      text: match[0], index: match.index
    });
  }
  if (!out.length) {
    for (const match of source.matchAll(/([01]?\d|2[0-3])[.．]([0-5]\d)(?!\d)/g)) {
      const rawHour = Number(match[1]);
      const minute = Number(match[2]);
      const before = source.slice(Math.max(0, match.index - 8), match.index);
      const after = source.slice(match.index + match[0].length, match.index + match[0].length + 12);
      if (/^[号日月]/.test(after)) continue;
      const periodBefore = /(?:上午|早上|早晨|凌晨|中午|下午|傍晚|晚上|今晚|明晚|夜里|夜间|今早|明早)\s*$/.test(before);
      if (rawHour <= 12 && minute <= 31 && !periodBefore && !/左右|前后|浮动|上下/.test(after)) continue;
      const prefix = source.slice(Math.max(0, match.index - 8), match.index);
      const hasPeriod = /上午|早上|早晨|凌晨|中午|下午|傍晚|晚上|今晚|明晚|夜里|夜间|今早|明早/.test(prefix);
      const nightPeriod = /晚上|今晚|明晚|夜里|夜间/.test(prefix);
      const middayPeriod = /中午/.test(prefix);
      let hour = rawHour;
      let dayOffset = 0;
      if ((/下午|傍晚/.test(prefix) || nightPeriod) && hour < 12) hour += 12;
    if (middayPeriod && hour < 11) hour += 12;
      if (nightPeriod && rawHour === 12) { hour = 0; dayOffset = 1; }
      out.push({ hour, rawHour, minute, hasPeriod, dayOffset, style: 'decimal', text: match[0], index: match.index });
    }
  }
  return out;
}

export function messageClocks(text) {
  const source = String(text || '').trim();
  return naturalClocks(/^(?:[01]?\d|2[0-3])$/.test(source) ? `${source}点` : source);
}

function calendarParts(date, kind, rollWhenPast = false) {
  if (Number.isNaN(date.getTime())) return null;
  return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate(), kind, rollWhenPast };
}

export function explicitCalendarDate(text, base = new Date()) {
  const source = String(text || '');
  const anchor = new Date(base);
  if (Number.isNaN(anchor.getTime())) return null;

  const iso = /((?:19|20)\d{2})\s*[-/.]\s*(\d{1,2})\s*[-/.]\s*(\d{1,2})/.exec(source);
  const numeric = iso || /(?:(\d{4})\s*年\s*)?(\d{1,2})\s*(?:月|[./-])\s*(\d{1,2})\s*(?:日|号)?(?![点時时])/.exec(source)
    || /(?:(\d{4})\s*年\s*)?([一二两三四五六七八九十]{1,3})月([一二两三四五六七八九十]{1,3})(?:日|号)/.exec(source);
  const calendarNumber = (value) => /^\d+$/.test(value) ? Number(value) : parseChineseNumber(value);
  if (numeric && !naturalClocks(source).some((clock) => clock.style === 'decimal' && clock.text === numeric[0])) {
    const year = numeric[1] ? Number(numeric[1]) : anchor.getFullYear();
    const month = calendarNumber(numeric[2]);
    const day = calendarNumber(numeric[3]);
    const date = new Date(year, month - 1, day);
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
    return calendarParts(date, 'numeric');
  }

  const dayOnly = [...source.matchAll(/(?:^|[^\d])([1-9]|[12]\d|3[01]|[一二两三四五六七八九十]{1,3})\s*(?:(?:日|号)(?![点時时])|(?=早上|早晨|上午|中午|下午|傍晚|晚上))/g)]
    .find((match) => !/(?:周|星期|礼拜)\s*$/.test(source.slice(0, match.index + match[0].indexOf(match[1]))));
  if (dayOnly) {
    const day = calendarNumber(dayOnly[1]);
    const year = anchor.getFullYear();
    const month = anchor.getMonth() + 1;
    const date = new Date(year, month - 1, day);
    if (date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day) {
      return { year, month, day, kind: 'dayOfMonth', rollWhenPast: false };
    }
  }

  const relative = /大后天|后天|明儿|明天|明日|明早|明晚|今儿|今天|今日|今早|今晚/.exec(source);
  if (relative) {
    const offset = relative[0] === '大后天' ? 3
      : relative[0] === '后天' ? 2
        : /明儿|明天|明日|明早|明晚/.test(relative[0]) ? 1 : 0;
    anchor.setDate(anchor.getDate() + offset);
    return calendarParts(anchor, 'relative');
  }

  const weekday = /(下下个|下个|下周|下星期|下礼拜|本周|这周|本星期|本礼拜|上周|上个|上星期|上礼拜|周|星期|礼拜)([一二三四五六日天])/.exec(source);
  if (!weekday) return null;
  const targetDay = weekday[2] === '日' || weekday[2] === '天' ? 0 : parseChineseNumber(weekday[2]);
  const weekOffset = /^下下/.test(weekday[1]) ? 2
    : /^下/.test(weekday[1]) ? 1
      : /^上/.test(weekday[1]) ? -1
        : /^本|^这/.test(weekday[1]) ? 0 : null;
  const diff = targetDay - anchor.getDay() + (weekOffset === null ? 0 : weekOffset * 7);
  anchor.setDate(anchor.getDate() + diff);
  return calendarParts(anchor, 'weekday', weekOffset === null);
}

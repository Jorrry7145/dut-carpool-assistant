import { explicitCalendarDate, naturalClocks, normalizeHyphenClocks } from './natural-language.js';

export function periodKeyOfText(text) {
  const source = String(text || '');
  const full = ['早上', '上午', '早晨', '中午', '下午', '傍晚', '晚上', '今晚', '明晚', '全天'].find((key) => source.includes(key));
  if (full) return full;
  const short = /([早中晚])(?=\s*(?:$|[，,。！？!?、]|学校|校区|去|回|从|到|往|出|搭|拼|时间|[点時时]|\d|[一二两三四五六七八九十]))/.exec(source);
  return short ? ({ 早: '早上', 中: '中午', 晚: '晚上' })[short[1]] : null;
}

export function timeRangeMatch(text) {
  const source = normalizeHyphenClocks(text);
  const colon = /(\d{1,2})\s*[:：]\s*(\d{2})\s*(?:-|~|～|—|–|至|到)+\s*(\d{1,2})\s*[:：]\s*(\d{2})/.exec(source);
  if (colon) return { match: colon, index: colon.index, isCN: false };
  const number = String.raw`(?:\d{1,2}|[零〇一二两俩仨三四五六七八九十]{1,3})`;
  const cn = new RegExp(`(${number})(?:\\s*[点時时]\\s*(半|${number}\\s*分?)?)?\\s*(?:到|至|[-~～—–])\\s*(${number})(?:\\s*[点時时]\\s*(半|${number}\\s*分?)?)?`).exec(source);
  if (!cn) return null;
  const start = naturalClocks(`${cn[1]}点${cn[2] || ''}`)[0];
  const end = naturalClocks(`${cn[3]}点${cn[4] || ''}`)[0];
  if (!start || !end) return null;
  return { match: [cn[0], start.rawHour, start.minute, end.rawHour, end.minute], index: cn.index, isCN: true };
}

export function hasExplicitTimeRange(text) {
  return Boolean(timeRangeMatch(text));
}

export function parseTimeFacts(text, baseTs = Date.now()) {
  const source = String(text || '');
  const clocks = naturalClocks(source);
  const range = timeRangeMatch(source);
  return {
    calendar: explicitCalendarDate(source, baseTs),
    clocks,
    period: periodKeyOfText(source),
    range,
    negotiable: /时间可(?:再)?议/.test(source),
    hasPreciseTime: clocks.length > 0 || Boolean(range)
  };
}

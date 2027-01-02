import { naturalClocks } from './natural-language.js';
import { normalizePlace } from './places.js';
import { hasCarpoolDemandIntent } from './missed-demand.js';

export function isCarpoolBusinessMessage(entry) {
  const text = String(entry?.text || '').trim();
  if (!text) return false;
  if (hasCarpoolDemandIntent(text)) return true;
  if (/拼车|车主|订单|单号|报修|故障|群公告|隐私|注销|怎么用|帮助/.test(text)) return true;
  if (/取消|退单|退出|修改|改成|改到|推迟|提前|出发地|目的地|人数|上限/.test(text)) return true;
  if (/^(?:\d{1,2}|[一二两三四五六七八九十])\s*(?:=|＝|等)\s*(?:\d{1,2}|[一二两三四五六七八九十])?$/.test(text)) return true;
  if (text.length <= 12 && normalizePlace(text)) return true;
  if (text.length <= 16 && naturalClocks(text).length > 0) return true;
  if (entry?.reply?.mid != null && /带我|加我|捎我|算我|我也去|一起去|一起走|\+\s*1/.test(text)) return true;
  return false;
}

export function hasCarpoolBusinessMessage(entries) {
  return (entries || []).some(isCarpoolBusinessMessage);
}

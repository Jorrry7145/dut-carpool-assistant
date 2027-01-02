export const CARPOOL_SAFETY_REMINDER = '⚠️ 安全提醒：拼车前请核实对方身份与车辆信息，谨防诈骗';

export function withCarpoolSafetyReminder(text) {
  const body = String(text || '').trimEnd();
  if (body.endsWith(CARPOOL_SAFETY_REMINDER)) return body;
  return body ? `${body}\n${CARPOOL_SAFETY_REMINDER}` : CARPOOL_SAFETY_REMINDER;
}

export function withCarpoolSafetyReminderSegments(segments) {
  const items = Array.isArray(segments) ? [...segments] : [];
  const text = items.filter((seg) => seg?.type === 'text')
    .map((seg) => String(seg.data?.text || '')).join('').trimEnd();
  if (text.endsWith(CARPOOL_SAFETY_REMINDER)) return items;
  items.push({ type: 'text', data: { text: `\n${CARPOOL_SAFETY_REMINDER}` } });
  return items;
}

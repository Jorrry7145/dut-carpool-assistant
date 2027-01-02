import { OneBotClient } from './onebot.js';

const READ_ACTIONS = new Set([
  'get_login_info',
  'get_group_list',
  'get_group_info',
  'get_group_member_info',
  'get_group_member_list',
  'get_group_msg_history',
  'get_msg',
  'get_forward_msg',
  'get_image',
  'get_record',
  'get_friend_list',
  'fetch_custom_face_detail',
  'get_status',
  'get_version_info'
]);

export class ReadOnlyOneBotClient extends OneBotClient {
  constructor(options) {
    super(options);
    this.manualReviewAdminQq = String(options.manualReviewAdminQq || '');
  }

  async call(action, params = {}, timeoutMs = null) {
    const text = typeof params.message === 'string'
      ? params.message
      : (Array.isArray(params.message) ? params.message.map((seg) => String(seg?.data?.text || '')).join('') : '');
    const manualReview = action === 'send_private_msg'
      && this.manualReviewAdminQq && String(params.user_id) === this.manualReviewAdminQq
      && text.startsWith('[加群申请人工复核]');
    if (manualReview) return super.call(action, params, timeoutMs);
    if (!READ_ACTIONS.has(action)) {
      throw new Error(`只读采集账号禁止此操作：${action}`);
    }
    return super.call(action, params, timeoutMs);
  }
}

export function isCollectorSilentGroup(config, groupId) {
  return (config?.collectorOnebot?.silentGroups || []).map(String).includes(String(groupId));
}

export const IMAGE_SAFETY_REJECTED = 'image_safety_rejected';
export const IMAGE_SAFETY_MESSAGE = '上游安全审核拒绝，请更换其他模型';

/** 仅识别明确的拒绝原因，查询超时、服务异常和普通 403 不能据此判为审核拒绝。 */
export function isImageSafetyRejection(message: unknown): boolean {
  return typeof message === 'string'
    && /\brejected by (?:the|our) safety system\b|\bcontent_policy_violation\b/i.test(message);
}

/** 兼容已保存的英文错误，不在用户界面回显上游附带的请求内容。 */
export function imageFailureForClient(status: unknown, message: unknown) {
  return status === 'failed' && isImageSafetyRejection(message)
    ? IMAGE_SAFETY_MESSAGE
    : message;
}

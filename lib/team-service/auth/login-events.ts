/**
 * 团队登录事件：登录失败、因多次失败被拒、锁定被解除。
 *
 * 只描述“谁、为什么”，绝不携带密码或会话令牌。工号不存在时也不记录用户输入的内容：
 * 员工可能把 6 位一次性密码误填进工号栏，原样写进日志就等于泄露了一个还能用的密码。
 */

export type TeamLoginFailureReason =
  | 'unknown_employee'
  | 'account_disabled'
  | 'wrong_password'
  | 'credential_consumed'
  | 'account_changed'
  | 'server_busy';

export type TeamLoginEvent =
  | {
    type: 'login_failed';
    /** 工号不存在时为 null（见文件头）。 */
    employeeId: string | null;
    reason: TeamLoginFailureReason;
    /** 本轮限流窗口内的失败次数；不计入限流的原因为 null。 */
    failureCount: number | null;
    /** 这次失败触发锁定时的解锁时间。 */
    lockedUntil: string | null;
  }
  | { type: 'login_blocked'; employeeId: string | null; lockedUntil: string }
  | { type: 'lock_released'; employeeId: string };

const REASON_TEXT: Record<TeamLoginFailureReason, string> = {
  unknown_employee: '工号不存在或已删除',
  account_disabled: '账号已停用',
  wrong_password: '密码不正确',
  credential_consumed: '一次性密码已用过',
  account_changed: '校验期间账号被重置或停用',
  server_busy: '密码校验繁忙',
};

function localClock(iso: string): string {
  const date = new Date(iso);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function who(employeeId: string | null): string {
  return employeeId === null ? '工号=（未注册，不记录输入）' : `工号=${employeeId}`;
}

export function describeTeamLoginEvent(event: TeamLoginEvent): { level: 'info' | 'warn'; message: string } {
  if (event.type === 'lock_released') {
    return { level: 'info', message: `登录锁定已解除 工号=${event.employeeId}（账号被重置、启用、恢复或本人改了密码）` };
  }
  if (event.type === 'login_blocked') {
    return { level: 'warn', message: `登录被拒 ${who(event.employeeId)} 原因=login_rate_limited（失败次数过多，锁定到 ${localClock(event.lockedUntil)}）` };
  }
  const count = event.failureCount === null ? '' : ` 本轮第 ${event.failureCount} 次`;
  const locked = event.lockedUntil ? `，已锁定到 ${localClock(event.lockedUntil)}` : '';
  return {
    level: 'warn',
    message: `登录失败 ${who(event.employeeId)} 原因=${event.reason}（${REASON_TEXT[event.reason]}）${count}${locked}`,
  };
}

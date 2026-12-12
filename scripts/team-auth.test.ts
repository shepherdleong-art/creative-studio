import { teamViewSessionScope } from '../lib/team-service/auth/view-scope.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-team-auth-'));
const dbPath = path.join(fixtureRoot, 'workbench.db');
const db = new Database(dbPath);
db.pragma('foreign_keys = ON');

const { TEAM_SERVICE_MIGRATIONS } = await import('../lib/team-service/schema.ts');
for (const migration of TEAM_SERVICE_MIGRATIONS) db.exec(migration.sql);

const { BoundedKdfScheduler, createTeamAuthService, SESSION_NO_EXPIRY } = await import('../lib/team-service/auth/service.ts');
const { describeTeamLoginEvent } = await import('../lib/team-service/auth/login-events.ts');
type LoginEvent = Parameters<typeof describeTeamLoginEvent>[0];
const { initializeFirstAdministrator } = await import('../lib/team-service/auth/local-admin.ts');
const { assertIdentityOperationAllowed, createInternalTaskPrincipal } = await import('../lib/team-service/auth/types.ts');

let clock = new Date('2026-11-02T08:00:00.000Z');
const now = () => new Date(clock);
const kdf = new BoundedKdfScheduler({ maxConcurrent: 2, maxQueue: 16 });
const loginEvents: LoginEvent[] = [];
const service = createTeamAuthService({
  db,
  now,
  kdf,
  passwordParams: { N: 1024, r: 8, p: 1 },
  loginRateLimit: { maxFailures: 5, windowMs: 15 * 60_000 },
  onLoginEvent: (event) => loginEvents.push(event),
});

async function expectMessage(promise: Promise<unknown>, code: string, message: RegExp): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    const failure = error as { code?: string; message?: string };
    assert.equal(failure.code, code);
    assert.match(failure.message ?? '', message);
    return true;
  });
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    return Boolean(error && typeof error === 'object' && 'code' in error && error.code === code);
  });
}

async function login(employeeId: string, password: string) {
  return service.login({ employeeId, password });
}

try {
  const initialized = await initializeFirstAdministrator({
    db,
    employeeId: '00001',
    displayName: '首管理员',
    now,
    kdf,
    passwordParams: { N: 1024, r: 8, p: 1 },
  });
  assert.match(initialized.credential, /^\d{6}$/, '首次管理员使用 6 位一次性凭据');
  await expectCode(initializeFirstAdministrator({
    db,
    employeeId: '00002',
    displayName: '重复认领',
    now,
    kdf,
    passwordParams: { N: 1024, r: 8, p: 1 },
  }), 'admin_already_initialized');

  const adminLogin = await login('00001', initialized.credential);
  assert.equal(adminLogin.principal.mustChangePassword, true);
  assert.throws(() => assertIdentityOperationAllowed(adminLogin.principal, 'business'), /改密/);
  assertIdentityOperationAllowed(adminLogin.principal, 'session');
  assertIdentityOperationAllowed(adminLogin.principal, 'change-password');
  assertIdentityOperationAllowed(adminLogin.principal, 'logout');
  const admin = await service.changeOwnPassword(
    adminLogin.principal,
    '',
    'admin-new-password-001',
  );
  assert.equal(admin.mustChangePassword, false);
  const adminSession = await login('00001', 'admin-new-password-001');
  const activeAdmin = adminSession.principal;
  await expectCode(login('00001', initialized.credential), 'invalid_credentials');

  const employeeCredential = await service.createUser(activeAdmin, {
    employeeId: '00123',
    displayName: '员工甲',
    role: 'employee',
  });
  const secondEmployeeCredential = await service.createUser(activeAdmin, {
    employeeId: '00124',
    displayName: '员工乙',
    role: 'employee',
  });
  assert.equal(employeeCredential.user.employeeId, '00123');
  const employeePasswordRow = db.prepare('SELECT employeeId, passwordHash FROM team_users WHERE id = ?').get(employeeCredential.user.id) as { employeeId: string; passwordHash: string };
  assert.equal(employeePasswordRow.employeeId, '00123');
  assert.match(employeePasswordRow.passwordHash, /^scrypt\$N=1024,r=8,p=1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
  assert.equal((db.prepare('SELECT COUNT(*) AS count FROM team_users').get() as { count: number }).count, 3);
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('team_users') WHERE name LIKE '%pause%' OR name LIKE '%fee%' OR name LIKE '%concurr%'").get() as { count: number }).count, 0, '账号状态不得混入 ticket 06 的付费字段');

  const employeeLogin = await login('00123', employeeCredential.credential);
  assert.equal(employeeLogin.principal.employeeId, '00123');
  assert.equal(employeeLogin.principal.role, 'employee');
  assert.equal(employeeLogin.token.length, 43, '32 字节不透明 token 的 base64url 长度');
  // 一次性凭据只能消费一次；重复登录必须失败，但已建立的改密会话仍然有效。
  await expectCode(login('00123', employeeCredential.credential), 'credential_consumed');
  const consumedRow = db.prepare('SELECT credentialConsumedAt FROM team_users WHERE id = ?')
    .get(employeeCredential.user.id) as { credentialConsumedAt: string | null };
  assert.ok(consumedRow.credentialConsumedAt, '凭据消费时间已持久化');
  assert.equal(service.resolveSession(employeeLogin.token)?.userId, employeeCredential.user.id, '消费不撤销本次会话');
  const storedSession = db.prepare('SELECT tokenHash, absoluteExpiresAt FROM team_sessions WHERE id = ?').get(employeeLogin.principal.sessionId) as { tokenHash: string; absoluteExpiresAt: string };
  assert.match(storedSession.tokenHash, /^[a-f0-9]{64}$/);
  assert.notEqual(storedSession.tokenHash, employeeLogin.token);
  assert.equal(storedSession.absoluteExpiresAt, SESSION_NO_EXPIRY, '新会话写入“不过期”哨兵值');
  assert.equal(employeeLogin.principal.absoluteExpiresAt, SESSION_NO_EXPIRY);
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM team_users').all()).includes(employeeCredential.credential), false);
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM team_sessions').all()).includes(employeeLogin.token), false);

  // 会话不按时间过期：一年半以后仍然有效，直到退出、改密或被管理员重置/停用。
  clock = new Date('2028-05-02T08:00:00.000Z');
  assert.equal(service.resolveSession(employeeLogin.token)?.userId, employeeCredential.user.id, '登录状态不再 30 天到期');
  // 升级前建立的会话行里还留着 30 天到期时间：不再读取，对外报告哨兵值。
  db.prepare('UPDATE team_sessions SET absoluteExpiresAt = ? WHERE id = ?')
    .run('2026-12-02T08:00:00.000Z', employeeLogin.principal.sessionId);
  const legacySession = service.resolveSession(employeeLogin.token);
  assert.equal(legacySession?.userId, employeeCredential.user.id, '旧会话过了原到期时间仍然有效');
  assert.equal(legacySession?.absoluteExpiresAt, SESSION_NO_EXPIRY, '前端不会在旧到期时间把人送回登录页');
  // Cookie 值可带记住登录标记；只认得 .s 与 .pYYYYMMDD，其余标记一律无效。
  assert.equal(service.resolveSession(`${employeeLogin.token}.s`)?.userId, employeeCredential.user.id);
  assert.equal(service.resolveSession(`${employeeLogin.token}.p20261102`)?.userId, employeeCredential.user.id);
  for (const forged of [`${employeeLogin.token}.x`, `${employeeLogin.token}.p20261302`, '.s', `${employeeLogin.token}.p2026110`]) {
    assert.equal(service.resolveSession(forged), null, `无效 Cookie 标记 ${forged.slice(-10)}`);
  }
  clock = new Date('2026-11-02T08:00:00.000Z');

  await expectCode(service.createUser(employeeLogin.principal, {
    employeeId: '00999', displayName: '越权', role: 'employee',
  }), 'password_change_required');

  const employee = await service.changeOwnPassword(
    employeeLogin.principal,
    '',
    'employee-new-password-123',
  );
  assert.equal(service.resolveSession(employeeLogin.token), null, '改密后原会话必须重新认证');
  const relogin = await login('00123', 'employee-new-password-123');
  await expectCode(service.createUser(relogin.principal, {
    employeeId: '00999', displayName: '越权', role: 'employee',
  }), 'admin_required');
  await expectCode(login('00123', employeeCredential.credential), 'invalid_credentials');
  await expectCode(service.changeOwnPassword(relogin.principal, 'wrong-current-password', 'another-new-password-123'), 'invalid_credentials');

  await expectCode(service.changeOwnPassword({ ...relogin.principal, mustChangePassword: true }, '', 'another-new-password-123'), 'invalid_credentials');
  await expectCode(service.changeOwnPassword(employeeLogin.principal, '', 'another-new-password-123'), 'session_invalid');

  assert.ok(relogin.principal.sessionId);
  await service.setUserRole(activeAdmin, employee.userId, 'admin');
  const adminWindowScope = teamViewSessionScope(service.resolveSession(relogin.token)!);
  assert.equal(service.resolveSession(relogin.token)?.role, 'admin', '角色每请求联查，而不是封进 cookie');
  await service.setUserRole(activeAdmin, employee.userId, 'employee');
  assert.equal(service.resolveSession(relogin.token)?.role, 'employee');
  assert.notEqual(teamViewSessionScope(service.resolveSession(relogin.token)!), adminWindowScope,
    'demotion changes the window scope while the authenticated cookie remains usable');

  const reset = await service.resetUserCredential(activeAdmin, employee.userId);
  assert.equal(service.resolveSession(employeeLogin.token), null, '重置立即撤销旧会话');
  await expectCode(login('00123', 'employee-new-password-123'), 'invalid_credentials');
  const resetLogin = await login('00123', reset.credential);
  assert.equal(resetLogin.principal.mustChangePassword, true);
  const afterReset = await service.changeOwnPassword(resetLogin.principal, '', 'employee-after-reset-123');
  await expectCode(login('00123', reset.credential), 'invalid_credentials');

  const secondLogin = await login('00124', secondEmployeeCredential.credential);
  const secondEmployee = await service.changeOwnPassword(secondLogin.principal, secondEmployeeCredential.credential, 'employee-two-new-password');
  const internal = createInternalTaskPrincipal(secondEmployee, {
    module: 'canvas', taskId: 'task-accepted-1', acceptedAt: now().toISOString(),
  });
  assert.equal(internal.kind, 'internal_task');
  assert.equal('sessionId' in internal, false);
  assert.equal(JSON.stringify(internal).includes(secondLogin.token), false);
  await service.setUserStatus(activeAdmin, secondLogin.principal.userId, 'disabled');
  assert.equal(service.resolveSession(secondLogin.token), null, '停用立即撤销会话');
  await expectCode(login('00124', 'employee-two-new-password'), 'invalid_credentials');
  assert.equal(internal.actorUserId, secondLogin.principal.userId, '已受理任务主体不依赖请求 cookie');
  await service.setUserStatus(activeAdmin, secondLogin.principal.userId, 'active');
  await login('00124', 'employee-two-new-password');

  // 一次性密码不再 24 小时作废：首次登录前一直有效，仍然只能用一次。
  const longLivedCredential = await service.createUser(activeAdmin, {
    employeeId: '00125', displayName: '长期凭据', role: 'employee',
  });
  assert.equal(longLivedCredential.user.credentialExpiresAt, null, '新发放的一次性密码不写到期时间');
  clock = new Date('2027-02-02T08:00:00.000Z');
  const lateFirstLogin = await login('00125', longLivedCredential.credential);
  assert.equal(lateFirstLogin.principal.mustChangePassword, true, '三个月后首次登录仍可用并进入改密');
  await expectCode(login('00125', longLivedCredential.credential), 'credential_consumed');
  clock = new Date('2026-11-02T08:00:00.000Z');

  // 升级前发放、早已过了原 24 小时期限的一次性密码重新可用。
  const legacyCredential = await service.createUser(activeAdmin, {
    employeeId: '00140', displayName: '旧凭据', role: 'employee',
  });
  db.prepare('UPDATE team_users SET credentialExpiresAt = ? WHERE id = ?')
    .run('2026-11-01T08:00:00.000Z', legacyCredential.user.id);
  assert.equal((await login('00140', legacyCredential.credential)).principal.mustChangePassword, true,
    '旧数据里的到期时间不再阻止首次登录');

  const limitedCredential = await service.createUser(activeAdmin, {
    employeeId: '00126', displayName: '限流员工', role: 'employee',
  });
  loginEvents.length = 0;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await expectMessage(login('00126', `wrong-${attempt}`), 'invalid_credentials', /^工号或凭据无效。$/);
  }
  await expectMessage(login('00126', 'wrong-2'), 'invalid_credentials', /再错 2 次将锁定 15 分钟/);
  await expectMessage(login('00126', 'wrong-3'), 'invalid_credentials', /再错 1 次将锁定 15 分钟/);
  await expectMessage(login('00126', 'wrong-4'), 'invalid_credentials', /已锁定 15 分钟；也可以请管理员重置密码/);
  clock = new Date('2026-11-02T08:03:30.000Z');
  await expectMessage(login('00126', limitedCredential.credential), 'login_rate_limited', /请 12 分钟后再试，或请管理员重置密码/);
  assert.deepEqual(loginEvents.map((event) => event.type),
    ['login_failed', 'login_failed', 'login_failed', 'login_failed', 'login_failed', 'login_blocked']);
  assert.deepEqual(loginEvents[0], {
    type: 'login_failed', employeeId: '00126', reason: 'wrong_password', failureCount: 1, lockedUntil: null,
  });
  assert.equal((loginEvents[4] as { lockedUntil: string | null }).lockedUntil, '2026-11-02T08:15:00.000Z');
  assert.equal(JSON.stringify(loginEvents).includes('wrong-'), false, '登录事件绝不携带密码');
  // 管理员重置一次性密码后立即解锁，不用等锁定到期。
  const unlocked = await service.resetUserCredential(activeAdmin, limitedCredential.user.id);
  assert.equal((await login('00126', unlocked.credential)).principal.mustChangePassword, true, '重置即解锁');
  assert.equal(loginEvents.at(-1)?.type, 'lock_released');
  clock = new Date('2026-11-02T08:00:00.000Z');

  // 停用期间的尝试导致锁定；管理员重新启用账号即解锁。
  const disabledLock = await service.createUser(activeAdmin, {
    employeeId: '00141', displayName: '停用后启用', role: 'employee',
  });
  await service.setUserStatus(activeAdmin, disabledLock.user.id, 'disabled');
  loginEvents.length = 0;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await expectCode(login('00141', disabledLock.credential), 'invalid_credentials');
  }
  assert.equal((loginEvents[0] as { reason: string }).reason, 'account_disabled');
  await expectCode(login('00141', disabledLock.credential), 'login_rate_limited');
  await service.setUserStatus(activeAdmin, disabledLock.user.id, 'active');
  assert.equal((await login('00141', disabledLock.credential)).principal.mustChangePassword, true, '启用即解锁');

  // 工号不存在时不记录输入内容（员工可能把一次性密码误填进工号栏）。
  loginEvents.length = 0;
  await expectCode(login('654321', 'whatever'), 'invalid_credentials');
  assert.deepEqual(loginEvents, [{
    type: 'login_failed', employeeId: null, reason: 'unknown_employee', failureCount: 1, lockedUntil: null,
  }]);
  assert.equal(describeTeamLoginEvent(loginEvents[0]).message.includes('654321'), false);
  assert.match(describeTeamLoginEvent({
    type: 'login_failed', employeeId: '00126', reason: 'wrong_password', failureCount: 3, lockedUntil: null,
  }).message, /^登录失败 工号=00126 原因=wrong_password（密码不正确） 本轮第 3 次$/);

  // 一次性密码已用过：密码本身是对的，不计入限流。
  const consumedOnce = await service.createUser(activeAdmin, {
    employeeId: '00142', displayName: '重复使用凭据', role: 'employee',
  });
  await login('00142', consumedOnce.credential);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await expectCode(login('00142', consumedOnce.credential), 'credential_consumed');
  }

  const passwordChangeCredential = await service.createUser(activeAdmin, {
    employeeId: '00127', displayName: '双设备改密', role: 'employee',
  });
  const passwordChangeInitial = await login('00127', passwordChangeCredential.credential);
  await service.changeOwnPassword(passwordChangeInitial.principal, passwordChangeCredential.credential, 'before-password-change');
  const currentDevice = await login('00127', 'before-password-change');
  const otherDevice = await login('00127', 'before-password-change');
  await service.changeOwnPassword(currentDevice.principal, 'before-password-change', 'after-password-change');
  assert.equal(service.resolveSession(currentDevice.token), null, '改密后当前设备旧凭据必须失效');
  assert.equal(service.resolveSession(otherDevice.token), null, '改密后其他设备旧凭据必须撤销');
  const reauthenticated = await login('00127', 'after-password-change');
  assert.equal(reauthenticated.principal.mustChangePassword, false);

  const secondAdminCredential = await service.createUser(activeAdmin, {
    employeeId: '00002', displayName: '第二管理员', role: 'admin',
  });
  const secondAdminLogin = await login('00002', secondAdminCredential.credential);
  const secondAdmin = await service.changeOwnPassword(secondAdminLogin.principal, secondAdminCredential.credential, 'second-admin-password');
  const activeSecondAdmin = (await login('00002', 'second-admin-password')).principal;
  const removable = await service.createUser(activeAdmin, { employeeId: '00991', displayName: '待删除成员', role: 'employee' });
  const removableSession = await login('00991', removable.credential);
  await service.changeOwnPassword(removableSession.principal, '', 'removed-member-password');
  const removableActive = await login('00991', 'removed-member-password');
  assert.throws(() => service.deleteUser(removableActive.principal, employeeCredential.user.id), /管理员/);
  assert.throws(() => service.deleteUser(activeAdmin, activeAdmin.userId), /自己/);
  service.deleteUser(activeAdmin, removable.user.id);
  assert.ok(!service.listUsers(activeAdmin).some(user => user.id === removable.user.id), '删除后成员列表不再显示该账号');
  assert.equal(service.resolveSession(removableActive.token), null, '删除立即撤销已登录设备');
  await expectCode(login('00991', 'removed-member-password'), 'invalid_credentials');
  assert.ok(db.prepare('SELECT id FROM team_users WHERE id=? AND deletedAt IS NOT NULL').get(removable.user.id), '历史资源与费用仍可通过原 userId 追溯');
  assert.throws(() => service.setUserStatus(activeAdmin, removable.user.id, 'active'), /不存在/, '删除账号不能通过启用接口恢复登录');
  const recreated = await service.createUser(activeAdmin, {
    employeeId: '00991', displayName: '重建成员', role: 'employee',
  });
  assert.equal(recreated.restored, true, '同一工号重建必须恢复原身份');
  assert.equal(recreated.user.id, removable.user.id, '恢复后 userId 不变，历史项目、任务与费用继续归属同一成员');
  assert.equal(recreated.user.displayName, '重建成员');
  assert.equal(recreated.user.status, 'active');
  assert.equal(recreated.user.mustChangePassword, true);
  assert.equal(db.prepare('SELECT deletedAt FROM team_users WHERE id=?').pluck().get(removable.user.id), null);
  await expectCode(login('00991', 'removed-member-password'), 'invalid_credentials');
  const recreatedLogin = await login('00991', recreated.credential);
  assert.equal(recreatedLogin.principal.mustChangePassword, true);
  await expectCode(service.createUser(activeAdmin, {
    employeeId: '00991', displayName: '重复建号', role: 'employee',
  }), 'employee_id_exists');
  await service.setUserRole(activeSecondAdmin, activeAdmin.userId, 'employee');
  const freshSecondAdmin = activeSecondAdmin;
  for (const operation of [
    () => service.setUserRole(freshSecondAdmin, secondAdmin.userId, 'employee'),
    () => service.setUserStatus(freshSecondAdmin, secondAdmin.userId, 'disabled'),
    () => service.deleteUser(freshSecondAdmin, secondAdmin.userId),
  ]) {
    assert.throws(operation, (error: unknown) => Boolean(error && typeof error === 'object'
      && 'code' in error && error.code === 'last_admin_required'));
  }

  const logoutLogin = await login('00123', 'employee-after-reset-123');
  service.logout(logoutLogin.principal);
  assert.equal(service.resolveSession(logoutLogin.token), null);
  assert.equal(afterReset.role, 'employee');

  // 并发使用同一一次性凭据：恰好一次成功，另一次只得到可恢复的明确原因。
  const concurrentCredential = await service.createUser(freshSecondAdmin, {
    employeeId: '00128', displayName: '并发登录', role: 'employee',
  });
  const attempts = await Promise.allSettled([
    login('00128', concurrentCredential.credential),
    login('00128', concurrentCredential.credential),
  ]);
  assert.equal(attempts.filter((attempt) => attempt.status === 'fulfilled').length, 1);
  const rejected = attempts.find((attempt) => attempt.status === 'rejected') as PromiseRejectedResult;
  assert.equal((rejected.reason as { code?: string }).code, 'credential_consumed');

  // KDF 期间账号被重置：旧凭据登录不能成功，也不得消费新凭据。
  const gatedKdf = new BoundedKdfScheduler({ maxConcurrent: 1, maxQueue: 8 });
  const racingService = createTeamAuthService({
    db, now, kdf: gatedKdf, passwordParams: { N: 1024, r: 8, p: 1 },
  });
  const racedCredential = await service.createUser(freshSecondAdmin, {
    employeeId: '00129', displayName: 'KDF 竞态', role: 'employee',
  });
  let releaseKdf: (() => void) | undefined;
  const blocker = gatedKdf.schedule(() => new Promise<void>((resolve) => { releaseKdf = resolve; }));
  const racingLogin = racingService.login({ employeeId: '00129', password: racedCredential.credential });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const replaced = await service.resetUserCredential(freshSecondAdmin, racedCredential.user.id);
  releaseKdf!();
  await blocker;
  await expectCode(racingLogin, 'invalid_credentials');
  const replacedLogin = await racingService.login({ employeeId: '00129', password: replaced.credential });
  assert.equal(replacedLogin.principal.mustChangePassword, true);

  const scheduler = new BoundedKdfScheduler({ maxConcurrent: 2, maxQueue: 2 });
  let active = 0;
  let maximum = 0;
  const work = () => scheduler.schedule(async () => {
    active += 1;
    maximum = Math.max(maximum, active);
    await new Promise((resolve) => setTimeout(resolve, 15));
    active -= 1;
  });
  await Promise.all([work(), work(), work(), work()]);
  assert.equal(maximum, 2);
  const blockers = [work(), work(), work(), work()];
  await expectCode(work(), 'kdf_busy');
  await Promise.all(blockers);

  console.log('team auth tests passed');
} finally {
  db.close();
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
}

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { createInheritedActorPolicy } from '../../media-core/execution/pools.ts';
import {
  BoundedKdfScheduler,
  generateOneTimeCredential,
  hashPassword,
  PRODUCTION_SCRYPT_PARAMS,
  verifyPassword,
  type ScryptParams,
} from './passwords.ts';
import {
  assertIdentityOperationAllowed,
  TeamAuthError,
  type AuthPrincipal,
  type TeamRole,
  type TeamUserStatus,
  type TeamUserView,
} from './types.ts';
import type { TeamLoginEvent, TeamLoginFailureReason } from './login-events.ts';
import { decodeSessionCookieValue } from './session-cookie.ts';

export { BoundedKdfScheduler } from './passwords.ts';

/**
 * 登录状态和一次性密码都不按时间过期（2026-12-11 起，原为会话 30 天、一次性密码 24 小时）。
 *
 * - 会话只在退出登录、改密、管理员重置/停用/删除账号时撤销。`team_sessions.absoluteExpiresAt`
 *   是 NOT NULL 的历史列：新会话写入这个哨兵值，旧会话里留下的 30 天到期时间不再读取。
 * - 一次性密码在首次登录前一直有效，仍然只能用一次（`credentialConsumedAt`）；
 *   `credentialExpiresAt` 新写入一律为 NULL，旧数据里的到期时间同样不再读取。
 */
export const SESSION_NO_EXPIRY = '9999-12-31T23:59:59.999Z';

interface UserRow {
  id: string;
  employeeId: string;
  displayName: string;
  role: TeamRole;
  status: TeamUserStatus;
  passwordHash: string;
  mustChangePassword: number;
  credentialExpiresAt: string | null;
  credentialConsumedAt: string | null;
  sessionVersion: number;
  createdAt: string;
  updatedAt: string;
}

interface SessionRow {
  id: string;
  userId: string;
  sessionVersion: number;
  absoluteExpiresAt: string;
}

interface LoginFailure {
  count: number;
  windowStartedAt: number;
  blockedUntil: number;
  /** 记录失败时的账号指纹（见 `accountStamp`）；指纹变了，这条记录就作废。 */
  accountStamp: string | null;
}

export interface TeamAuthServiceOptions {
  db: Database.Database;
  now?: () => Date;
  kdf?: BoundedKdfScheduler;
  passwordParams?: ScryptParams;
  loginRateLimit?: { maxFailures: number; windowMs: number };
  /** 登录失败、被限流拒绝、锁定解除时回调；默认不记录。回调抛错不影响登录。 */
  onLoginEvent?: (event: TeamLoginEvent) => void;
}

export interface LoginResult {
  principal: AuthPrincipal;
  token: string;
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function userView(row: UserRow): TeamUserView {
  return {
    id: row.id,
    employeeId: row.employeeId,
    displayName: row.displayName,
    role: row.role,
    status: row.status,
    mustChangePassword: row.mustChangePassword === 1,
    credentialExpiresAt: row.credentialExpiresAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function validateEmployeeId(value: string): string {
  const employeeId = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(employeeId)) {
    throw new TeamAuthError('invalid_employee_id', '工号格式无效。');
  }
  return employeeId;
}

function validateDisplayName(value: string): string {
  const displayName = value.trim();
  if (!displayName || displayName.length > 80) {
    throw new TeamAuthError('invalid_display_name', '姓名不能为空且不能超过 80 个字符。');
  }
  return displayName;
}

function validateNewPassword(value: string): void {
  if (value.length < 6 || value.length > 128) {
    throw new TeamAuthError('invalid_password', '新密码须为 6–128 个字符。');
  }
}

/**
 * 账号凭据状态的指纹。管理员重置一次性密码、启用、恢复账号，或本人改密，都会改变
 * sessionVersion 或 status，此前累计的登录失败随之作废——管理员处理完不用再等锁定到期。
 * 这个判断在登录时现查数据库，所以本机命令行恢复管理员（另一个进程）同样生效。
 */
function accountStamp(user: UserRow | undefined): string | null {
  return user ? `${user.sessionVersion}:${user.status}` : null;
}

export function createTeamAuthService(options: TeamAuthServiceOptions) {
  const db = options.db;
  const now = options.now ?? (() => new Date());
  const kdf = options.kdf ?? new BoundedKdfScheduler({ maxConcurrent: 1, maxQueue: 32 });
  const passwordParams = options.passwordParams ?? PRODUCTION_SCRYPT_PARAMS;
  const rateLimit = options.loginRateLimit ?? { maxFailures: 5, windowMs: 15 * 60_000 };
  const failures = new Map<string, LoginFailure>();
  const onLoginEvent = options.onLoginEvent;

  function emit(event: TeamLoginEvent): void {
    if (!onLoginEvent) return;
    try {
      onLoginEvent(event);
    } catch {
      // 记日志失败不能把一次登录变成 500。
    }
  }

  function userById(id: string): UserRow | undefined {
    return db.prepare('SELECT * FROM team_users WHERE id = ? AND deletedAt IS NULL').get(id) as UserRow | undefined;
  }

  function userByEmployeeId(employeeId: string): UserRow | undefined {
    return db.prepare('SELECT * FROM team_users WHERE employeeId = ? AND deletedAt IS NULL').get(employeeId) as UserRow | undefined;
  }

  function principalFrom(row: UserRow, session: SessionRow): AuthPrincipal {
    return {
      kind: 'user',
      userId: row.id,
      employeeId: row.employeeId,
      displayName: row.displayName,
      role: row.role,
      sessionId: session.id,
      sessionVersion: row.sessionVersion,
      mustChangePassword: row.mustChangePassword === 1,
      // 旧会话行里还留着 30 天到期时间；会话已不按时间过期，对外一律报告哨兵值，
      // 前端（TeamViewPresenter 的到期跳转）不会在旧时间点把人送回登录页。
      absoluteExpiresAt: SESSION_NO_EXPIRY,
    };
  }

  function currentUserForSession(principal: AuthPrincipal): UserRow {
    const session = db.prepare(`
      SELECT * FROM team_sessions
      WHERE id = ? AND userId = ? AND revokedAt IS NULL
    `).get(principal.sessionId, principal.userId) as SessionRow | undefined;
    const user = userById(principal.userId);
    if (!session || !user || user.status !== 'active'
      || session.sessionVersion !== user.sessionVersion
      || principal.sessionVersion !== user.sessionVersion) {
      throw new TeamAuthError('session_invalid', '登录状态已失效，请重新登录。', 401);
    }
    return user;
  }

  function requireAdmin(principal: AuthPrincipal): UserRow {
    assertIdentityOperationAllowed(principal, 'users');
    const user = currentUserForSession(principal);
    if (user.role !== 'admin') throw new TeamAuthError('admin_required', '需要管理员权限。', 403);
    return user;
  }

  function lockMinutes(untilMs: number, fromMs: number): number {
    return Math.max(1, Math.ceil((untilMs - fromMs) / 60_000));
  }

  /**
   * 锁定期内直接拒绝（在昂贵的 scrypt 之前）。账号指纹变了——管理员重置/启用/恢复了账号，
   * 或本人改了密码——旧的失败记录作废，不用等锁定到期。
   */
  function checkRateLimit(employeeId: string, user: UserRow | undefined): void {
    const timestamp = now().getTime();
    const failure = failures.get(employeeId);
    if (!failure) return;
    if (failure.accountStamp !== accountStamp(user)) {
      failures.delete(employeeId);
      if (user && failure.blockedUntil > timestamp) emit({ type: 'lock_released', employeeId });
      return;
    }
    if (failure.blockedUntil > timestamp) {
      emit({
        type: 'login_blocked',
        employeeId: user ? employeeId : null,
        lockedUntil: new Date(failure.blockedUntil).toISOString(),
      });
      throw new TeamAuthError(
        'login_rate_limited',
        `登录尝试过多，请 ${lockMinutes(failure.blockedUntil, timestamp)} 分钟后再试，或请管理员重置密码。`,
        429,
      );
    }
    if (timestamp - failure.windowStartedAt >= rateLimit.windowMs) failures.delete(employeeId);
  }

  /** 记一次计入限流的失败，返回给用户看的提示：快到上限时说明还能试几次。 */
  function recordFailure(employeeId: string, user: UserRow | undefined, reason: TeamLoginFailureReason): string {
    const timestamp = now().getTime();
    const stamp = accountStamp(user);
    const previous = failures.get(employeeId);
    const current = previous && previous.accountStamp === stamp
      && timestamp - previous.windowStartedAt < rateLimit.windowMs
      ? previous
      : { count: 0, windowStartedAt: timestamp, blockedUntil: 0, accountStamp: stamp };
    current.count += 1;
    const locked = current.count >= rateLimit.maxFailures;
    if (locked) current.blockedUntil = timestamp + rateLimit.windowMs;
    failures.set(employeeId, current);
    if (failures.size > 10_000) {
      for (const [key, value] of failures) {
        if (value.blockedUntil <= timestamp && timestamp - value.windowStartedAt >= rateLimit.windowMs) {
          failures.delete(key);
        }
      }
      for (const key of failures.keys()) {
        if (failures.size <= 10_000) break;
        failures.delete(key);
      }
    }
    emit({
      type: 'login_failed',
      employeeId: user ? employeeId : null,
      reason,
      failureCount: current.count,
      lockedUntil: locked ? new Date(current.blockedUntil).toISOString() : null,
    });
    const minutes = lockMinutes(timestamp + rateLimit.windowMs, timestamp);
    if (locked) return `工号或凭据无效。失败次数过多，已锁定 ${minutes} 分钟；也可以请管理员重置密码。`;
    const remaining = rateLimit.maxFailures - current.count;
    return remaining <= 2
      ? `工号或凭据无效。再错 ${remaining} 次将锁定 ${minutes} 分钟。`
      : '工号或凭据无效。';
  }

  function rejectLogin(employeeId: string, user: UserRow | undefined, reason: TeamLoginFailureReason): never {
    throw new TeamAuthError('invalid_credentials', recordFailure(employeeId, user, reason), 401);
  }

  async function login(input: { employeeId: string; password: string }): Promise<LoginResult> {
    let employeeId: string;
    try {
      employeeId = validateEmployeeId(input.employeeId);
    } catch {
      throw new TeamAuthError('invalid_credentials', '工号或凭据无效。', 401);
    }
    const user = userByEmployeeId(employeeId);
    checkRateLimit(employeeId, user);
    const password = typeof input.password === 'string' ? input.password.slice(0, 512) : '';
    let valid = false;
    try {
      valid = user ? await verifyPassword(password, user.passwordHash, kdf) : false;
    } catch (error) {
      if (error instanceof TeamAuthError && error.code === 'kdf_busy') {
        emit({ type: 'login_failed', employeeId, reason: 'server_busy', failureCount: null, lockedUntil: null });
      }
      throw error;
    }
    const timestamp = now();
    if (!user) rejectLogin(employeeId, user, 'unknown_employee');
    if (user.status !== 'active') rejectLogin(employeeId, user, 'account_disabled');
    if (!valid) rejectLogin(employeeId, user, 'wrong_password');
    const token = randomBytes(32).toString('base64url');
    const session: SessionRow = {
      id: randomUUID(),
      userId: user.id,
      sessionVersion: user.sessionVersion,
      absoluteExpiresAt: SESSION_NO_EXPIRY,
    };
    // 一次性凭据的消费与会话创建必须在同一事务内完成：
    // - KDF 期间账号被重置/停用时，passwordHash 或 status 已变化，登录失败；
    // - 条件更新保证并发请求最多一个成功（passwordHash 每次发放都不同，足以认出是哪一张凭据）；
    // - 建会话失败会回滚消费，不留下“已消费但无会话”的孤立状态。
    // 一次性凭据不再有到期时间：旧数据里的 credentialExpiresAt 一律忽略。
    const establish = db.transaction((): UserRow => {
      const current = userById(user.id);
      if (!current || current.status !== 'active'
        || current.passwordHash !== user.passwordHash || current.employeeId !== employeeId) {
        throw new TeamAuthError('invalid_credentials', '工号或凭据无效。', 401);
      }
      if (current.mustChangePassword === 1) {
        if (current.credentialConsumedAt) {
          throw new TeamAuthError(
            'credential_consumed',
            '该一次性凭据已被使用。如果没完成改密，请联系管理员重新发放一次性凭据。',
            401,
          );
        }
        const consumed = db.prepare(`
          UPDATE team_users SET credentialConsumedAt = ?
          WHERE id = ? AND mustChangePassword = 1 AND credentialConsumedAt IS NULL
            AND passwordHash = ? AND status = 'active'
        `).run(timestamp.toISOString(), current.id, current.passwordHash);
        if (consumed.changes !== 1) {
          throw new TeamAuthError('invalid_credentials', '工号或凭据无效。', 401);
        }
      }
      session.sessionVersion = current.sessionVersion;
      db.prepare(`
        INSERT INTO team_sessions (id, tokenHash, userId, sessionVersion, createdAt, absoluteExpiresAt, revokedAt)
        VALUES (?, ?, ?, ?, ?, ?, NULL)
      `).run(session.id, tokenHash(token), session.userId, session.sessionVersion,
        timestamp.toISOString(), session.absoluteExpiresAt);
      return current;
    });
    let current: UserRow;
    try {
      current = establish.immediate();
    } catch (error) {
      if (error instanceof TeamAuthError) {
        if (error.code === 'credential_consumed') {
          // 能走到这里说明密码本身是对的；不计入限流，管理员重新发放后即可登录。
          emit({ type: 'login_failed', employeeId, reason: 'credential_consumed', failureCount: null, lockedUntil: null });
        } else {
          rejectLogin(employeeId, user, 'account_changed');
        }
      }
      throw error;
    }
    failures.delete(employeeId);
    return { principal: principalFrom(current, session), token };
  }

  /**
   * 按 Cookie 值解析会话。接受 `<token>`（旧格式）以及带 `.s` / `.pYYYYMMDD` 标记的新格式，
   * 只取 token 部分做哈希比对（见 session-cookie.ts）。会话不按时间过期。
   */
  function resolveSession(cookieValue: string): AuthPrincipal | null {
    if (!cookieValue || cookieValue.length > 256) return null;
    const { token } = decodeSessionCookieValue(cookieValue);
    if (!token) return null;
    const session = db.prepare(`
      SELECT * FROM team_sessions WHERE tokenHash = ? AND revokedAt IS NULL
    `).get(tokenHash(token)) as SessionRow | undefined;
    if (!session) return null;
    const user = userById(session.userId);
    if (!user || user.status !== 'active' || user.sessionVersion !== session.sessionVersion) return null;
    return principalFrom(user, session);
  }

  async function reauthenticate(principal: AuthPrincipal, password: string): Promise<{ principal: AuthPrincipal; token: string }> {
    currentUserForSession(principal);
    if (principal.role !== 'admin') throw new TeamAuthError('admin_required', '需要管理员权限。', 403);
    const loginResult = await login({ employeeId: principal.employeeId, password });
    return loginResult;
  }

  async function changeOwnPassword(
    principal: AuthPrincipal,
    currentPassword: string,
    newPassword: string,
  ): Promise<AuthPrincipal> {
    assertIdentityOperationAllowed(principal, 'change-password');
    const user = currentUserForSession(principal);
    validateNewPassword(newPassword);
    // 一次性凭据已在登录时消费，首次改密凭有效会话继续；普通改密仍校验旧密码。
    // 以数据库中的账号状态为准，不能信任调用方传来的 mustChangePassword。
    const initialPasswordSetup = user.mustChangePassword === 1 && Boolean(user.credentialConsumedAt);
    if (!initialPasswordSetup && !await verifyPassword(currentPassword, user.passwordHash, kdf)) {
      throw new TeamAuthError('invalid_credentials', '当前密码或一次性凭据无效。', 401);
    }
    const nextHash = await hashPassword(newPassword, kdf, passwordParams);
    const timestamp = now().toISOString();
    const change = db.transaction(() => {
      const current = currentUserForSession(principal);
      if (current.passwordHash !== user.passwordHash) {
        throw new TeamAuthError('session_invalid', '登录状态已失效，请重新登录。', 401);
      }
      const nextVersion = current.sessionVersion + 1;
      db.prepare(`
        UPDATE team_users
        SET passwordHash = ?, mustChangePassword = 0, credentialExpiresAt = NULL,
            credentialConsumedAt = NULL, sessionVersion = ?, updatedAt = ?
        WHERE id = ? AND passwordHash = ?
      `).run(nextHash, nextVersion, timestamp, current.id, user.passwordHash);
      db.prepare('UPDATE team_sessions SET revokedAt = ? WHERE userId = ? AND revokedAt IS NULL')
        .run(timestamp, current.id);
      return nextVersion;
    });
    const nextVersion = change.immediate();
    return {
      ...principal,
      sessionVersion: nextVersion,
      mustChangePassword: false,
    };
  }

  function logout(principal: AuthPrincipal): void {
    assertIdentityOperationAllowed(principal, 'logout');
    db.prepare('UPDATE team_sessions SET revokedAt = ? WHERE id = ? AND userId = ? AND revokedAt IS NULL')
      .run(now().toISOString(), principal.sessionId, principal.userId);
  }

  /** 发放一次性密码：首次登录前一直有效，只能用一次（credentialExpiresAt 写 NULL）。 */
  async function issueCredential(): Promise<{ credential: string; passwordHash: string }> {
    const credential = generateOneTimeCredential();
    return {
      credential,
      passwordHash: await hashPassword(credential, kdf, passwordParams),
    };
  }

  async function initializeFirstAdministrator(input: { employeeId: string; displayName: string }) {
    const employeeId = validateEmployeeId(input.employeeId);
    const displayName = validateDisplayName(input.displayName);
    if ((db.prepare('SELECT COUNT(*) AS count FROM team_users').get() as { count: number }).count > 0) {
      throw new TeamAuthError('admin_already_initialized', '首个管理员已初始化。', 409);
    }
    const id = randomUUID();
    const timestamp = now().toISOString();
    const issued = await issueCredential();
    const create = db.transaction(() => {
      if ((db.prepare('SELECT COUNT(*) AS count FROM team_users').get() as { count: number }).count > 0) {
        throw new TeamAuthError('admin_already_initialized', '首个管理员已初始化。', 409);
      }
      db.prepare(`
        INSERT INTO team_users (
          id, employeeId, displayName, role, status, passwordHash, mustChangePassword,
          credentialExpiresAt, sessionVersion, createdAt, updatedAt
        ) VALUES (?, ?, ?, 'admin', 'active', ?, 1, NULL, 1, ?, ?)
      `).run(id, employeeId, displayName, issued.passwordHash, timestamp, timestamp);
    });
    create.immediate();
    return { user: userView(userById(id)!), credential: issued.credential };
  }

  async function createUser(actor: AuthPrincipal, input: {
    employeeId: string;
    displayName: string;
    role: TeamRole;
  }): Promise<{ user: TeamUserView; credential: string; restored: boolean }> {
    const employeeId = validateEmployeeId(input.employeeId);
    const displayName = validateDisplayName(input.displayName);
    if (!['employee', 'admin'].includes(input.role)) throw new TeamAuthError('invalid_role', '角色无效。');
    requireAdmin(actor);
    const issued = await issueCredential();
    const create = db.transaction(() => {
      requireAdmin(actor);
      const existing = db.prepare('SELECT id, deletedAt FROM team_users WHERE employeeId = ?')
        .get(employeeId) as { id: string; deletedAt: string | null } | undefined;
      if (existing && existing.deletedAt === null) {
        throw new TeamAuthError('employee_id_exists', '工号已存在。', 409);
      }
      const timestamp = now().toISOString();
      if (existing) {
        db.prepare(`
          UPDATE team_users
          SET displayName = ?, role = ?, status = 'active', deletedAt = NULL,
              passwordHash = ?, mustChangePassword = 1,
              credentialExpiresAt = NULL, credentialConsumedAt = NULL,
              sessionVersion = sessionVersion + 1, updatedAt = ?
          WHERE id = ?
        `).run(displayName, input.role, issued.passwordHash, timestamp, existing.id);
        db.prepare('UPDATE team_sessions SET revokedAt = ? WHERE userId = ? AND revokedAt IS NULL')
          .run(timestamp, existing.id);
        return { user: userView(userById(existing.id)!), restored: true };
      }
      const id = randomUUID();
      db.prepare(`
        INSERT INTO team_users (
          id, employeeId, displayName, role, status, passwordHash, mustChangePassword,
          credentialExpiresAt, sessionVersion, createdAt, updatedAt
        ) VALUES (?, ?, ?, ?, 'active', ?, 1, NULL, 1, ?, ?)
      `).run(id, employeeId, displayName, input.role, issued.passwordHash, timestamp, timestamp);
      createInheritedActorPolicy(db, id);
      return { user: userView(userById(id)!), restored: false };
    });
    return { ...create.immediate(), credential: issued.credential };
  }

  function listUsers(actor: AuthPrincipal): TeamUserView[] {
    requireAdmin(actor);
    return (db.prepare('SELECT * FROM team_users WHERE deletedAt IS NULL ORDER BY employeeId').all() as UserRow[]).map(userView);
  }

  async function resetUserCredential(actor: AuthPrincipal, userId: string) {
    requireAdmin(actor);
    const target = userById(userId);
    if (!target) throw new TeamAuthError('user_not_found', '账号不存在。', 404);
    const issued = await issueCredential();
    const reset = db.transaction(() => {
      requireAdmin(actor);
      const current = userById(userId);
      if (!current) throw new TeamAuthError('user_not_found', '账号不存在。', 404);
      const timestamp = now().toISOString();
      db.prepare(`
        UPDATE team_users SET passwordHash = ?, mustChangePassword = 1, credentialExpiresAt = NULL,
          credentialConsumedAt = NULL, sessionVersion = sessionVersion + 1, updatedAt = ? WHERE id = ?
      `).run(issued.passwordHash, timestamp, userId);
      db.prepare('UPDATE team_sessions SET revokedAt = ? WHERE userId = ? AND revokedAt IS NULL')
        .run(timestamp, userId);
    });
    reset.immediate();
    return { user: userView(userById(userId)!), credential: issued.credential };
  }

  function protectLastAdmin(target: UserRow): void {
    if (target.role !== 'admin' || target.status !== 'active') return;
    const remaining = db.prepare(`
      SELECT COUNT(*) AS count FROM team_users
      WHERE role = 'admin' AND status = 'active' AND id <> ?
    `).get(target.id) as { count: number };
    if (remaining.count === 0) throw new TeamAuthError('last_admin_required', '必须保留至少一位可用管理员。', 409);
  }

  function setUserRole(actor: AuthPrincipal, userId: string, role: TeamRole): TeamUserView {
    if (!['employee', 'admin'].includes(role)) throw new TeamAuthError('invalid_role', '角色无效。');
    const update = db.transaction(() => {
      requireAdmin(actor);
      const target = userById(userId);
      if (!target) throw new TeamAuthError('user_not_found', '账号不存在。', 404);
      if (role !== 'admin') protectLastAdmin(target);
      db.prepare('UPDATE team_users SET role = ?, updatedAt = ? WHERE id = ?')
        .run(role, now().toISOString(), userId);
      return userView(userById(userId)!);
    });
    return update.immediate();
  }

  function setUserStatus(actor: AuthPrincipal, userId: string, status: TeamUserStatus): TeamUserView {
    if (!['active', 'disabled'].includes(status)) throw new TeamAuthError('invalid_status', '账号状态无效。');
    const update = db.transaction(() => {
      requireAdmin(actor);
      const target = userById(userId);
      if (!target) throw new TeamAuthError('user_not_found', '账号不存在。', 404);
      if (status === 'disabled') protectLastAdmin(target);
      const timestamp = now().toISOString();
      db.prepare(`
        UPDATE team_users SET status = ?, sessionVersion = sessionVersion + ?, updatedAt = ? WHERE id = ?
      `).run(status, status === 'disabled' ? 1 : 0, timestamp, userId);
      if (status === 'disabled') {
        db.prepare('UPDATE team_sessions SET revokedAt = ? WHERE userId = ? AND revokedAt IS NULL')
          .run(timestamp, userId);
      }
      return userView(userById(userId)!);
    });
    return update.immediate();
  }

  function deleteUser(actor: AuthPrincipal, userId: string): void {
    db.transaction(() => {
      requireAdmin(actor);
      const target = userById(userId);
      if (!target) throw new TeamAuthError('user_not_found', '账号不存在。', 404);
      protectLastAdmin(target);
      if (actor.userId === userId) throw new TeamAuthError('cannot_delete_self', '不能删除自己的账号。', 409);
      const timestamp = now().toISOString();
      // Keep the identity referenced by projects, accepted tasks and billing history.
      db.prepare(`UPDATE team_users SET deletedAt=?, status='disabled', sessionVersion=sessionVersion+1, updatedAt=? WHERE id=?`)
        .run(timestamp, timestamp, userId);
      db.prepare('UPDATE team_sessions SET revokedAt=? WHERE userId=? AND revokedAt IS NULL').run(timestamp, userId);
    }).immediate();
  }

  async function recoverAdministrator(employeeIdInput: string) {
    const employeeId = validateEmployeeId(employeeIdInput);
    const target = userByEmployeeId(employeeId);
    if (!target) throw new TeamAuthError('user_not_found', '恢复命令要求既有账号；首管理员请使用初始化命令。', 404);
    const issued = await issueCredential();
    const recover = db.transaction(() => {
      const current = userByEmployeeId(employeeId);
      if (!current) throw new TeamAuthError('user_not_found', '账号不存在。', 404);
      const timestamp = now().toISOString();
      db.prepare(`
        UPDATE team_users SET role = 'admin', status = 'active', passwordHash = ?,
          mustChangePassword = 1, credentialExpiresAt = NULL, credentialConsumedAt = NULL,
          sessionVersion = sessionVersion + 1,
          updatedAt = ? WHERE id = ?
      `).run(issued.passwordHash, timestamp, current.id);
      db.prepare('UPDATE team_sessions SET revokedAt = ? WHERE userId = ? AND revokedAt IS NULL')
        .run(timestamp, current.id);
    });
    recover.immediate();
    return { user: userView(userByEmployeeId(employeeId)!), credential: issued.credential };
  }

  return {
    login,
    resolveSession,
    reauthenticate,
    changeOwnPassword,
    logout,
    initializeFirstAdministrator,
    createUser,
    listUsers,
    resetUserCredential,
    setUserRole,
    setUserStatus,
    deleteUser,
    recoverAdministrator,
  };
}

export type TeamAuthService = ReturnType<typeof createTeamAuthService>;

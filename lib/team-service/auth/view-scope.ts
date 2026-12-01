import { createHash } from 'node:crypto';
import type { AuthPrincipal } from './types.ts';

export function teamViewSessionScope(principal: AuthPrincipal) {
  return createHash('sha256').update(JSON.stringify([principal.userId, principal.sessionId, principal.sessionVersion, principal.role])).digest('hex');
}

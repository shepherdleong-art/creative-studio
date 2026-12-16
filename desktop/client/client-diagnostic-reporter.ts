import path from 'node:path';
import type { Session } from 'electron';
import {
  ClientDiagnosticQueue,
  clientDiagnosticAccountKey,
  type ClientDiagnosticInput,
  type ClientDiagnosticEvent,
} from './client-diagnostics';

interface ReporterOptions {
  origin: string;
  deploymentId?: string;
  stateRoot: string;
  clientDeviceId: string;
  clientVersion: string;
  session: Pick<Session, 'fetch' | 'cookies'>;
}

function reportBody(event: ClientDiagnosticEvent): Record<string, unknown> {
  return {
    clientEventId: event.clientEventId,
    ...(event.capturedAt ? { capturedAt: event.capturedAt } : {}),
    stage: event.stage,
    phase: event.phase,
    code: event.code,
    ...(event.taskId ? { taskId: event.taskId } : {}),
    ...(event.transferId ? { transferId: event.transferId } : {}),
    ...(event.resourceType ? { resourceType: event.resourceType } : {}),
    ...(event.resourceId ? { resourceId: event.resourceId } : {}),
    ...(event.clientEntry ? { clientEntry: event.clientEntry } : {}),
    ...(event.route ? { route: event.route } : {}),
    ...(event.operation ? { operation: event.operation } : {}),
    ...(event.exceptionType ? { exceptionType: event.exceptionType } : {}),
    ...(event.summaryCode ? { summaryCode: event.summaryCode } : {}),
    ...(event.messageFingerprint ? { messageFingerprint: event.messageFingerprint } : {}),
    ...(event.fingerprintVersion ? { fingerprintVersion: event.fingerprintVersion } : {}),
    ...(event.sourceFile ? { sourceFile: event.sourceFile } : {}),
    ...(event.sourceLine ? { sourceLine: event.sourceLine } : {}),
    ...(event.sourceColumn ? { sourceColumn: event.sourceColumn } : {}),
  };
}

/** Reporting failures stop here. They never become another diagnostic event. */
export class ClientDiagnosticReporter {
  private readonly origin: string;
  private identity: string | null = null;
  private identityGeneration = 0;
  private queue: ClientDiagnosticQueue | null = null;
  private readonly queues = new Map<string, ClientDiagnosticQueue>();
  private readonly verifiedAccounts = new Set<string>();
  private csrfToken: string | null = null;
  private flushing: Promise<void> | null = null;
  private flushAgain = false;
  private activeAbort: AbortController | null = null;

  constructor(private readonly options: ReporterOptions) {
    this.origin = new URL(options.origin).origin;
  }

  private accountRoot(userId: string): string {
    return path.join(this.options.stateRoot, 'accounts', clientDiagnosticAccountKey({
      deploymentId: this.options.deploymentId,
      origin: this.origin,
      userId,
      clientDeviceId: this.options.clientDeviceId,
    }));
  }

  private cancelInFlight(): void {
    this.identityGeneration += 1;
    this.activeAbort?.abort();
    this.activeAbort = null;
    this.csrfToken = null;
  }

  rebindIdentity(identity: { deploymentId: string; clientDeviceId: string }): void {
    this.cancelInFlight();
    this.options.deploymentId = identity.deploymentId;
    this.options.clientDeviceId = identity.clientDeviceId;
    this.queues.clear();
    const current = this.identity;
    this.identity = null;
    this.queue = null;
    if (current) this.setIdentity(current);
  }

  setIdentity(userId: string | null): void {
    if (this.identity === userId) return;
    this.cancelInFlight();
    this.identity = userId;
    if (userId) this.verifiedAccounts.add(userId);
    this.queue = userId
      ? this.queues.get(userId) ?? new ClientDiagnosticQueue(path.join(this.accountRoot(userId), 'diagnostics.json'))
      : null;
    if (userId && this.queue) this.queues.set(userId, this.queue);
  }

  capture(input: ClientDiagnosticInput): void {
    const owner = input.actorUserId ?? this.identity;
    if (!owner || !this.verifiedAccounts.has(owner)) return;
    try {
      let queue = this.queues.get(owner);
      if (!queue) {
        queue = new ClientDiagnosticQueue(path.join(this.accountRoot(owner), 'diagnostics.json'));
        this.queues.set(owner, queue);
      }
      queue.capture({
        ...input,
        clientVersion: !input.clientVersion || input.clientVersion === 'unknown'
          ? this.options.clientVersion
          : input.clientVersion,
      });
    } catch { /* A full or unavailable diagnostic disk must not interrupt work. */ }
  }

  report(input: ClientDiagnosticInput): void {
    this.capture(input);
    void this.flush().catch(() => undefined);
  }

  pending(): ClientDiagnosticEvent[] {
    return this.queue?.pending() ?? [];
  }

  private async cookieHeader(): Promise<string> {
    const cookies = await this.options.session.cookies.get({ url: this.origin });
    return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
  }

  private async csrf(generation: number): Promise<string> {
    if (this.csrfToken) return this.csrfToken;
    const response = await this.options.session.fetch(`${this.origin}/api/team/auth/csrf`, {
      headers: { accept: 'application/json', cookie: await this.cookieHeader() },
      credentials: 'include', cache: 'no-store', redirect: 'error',
    });
    if (generation !== this.identityGeneration) throw new Error('diagnostic_identity_changed');
    if (!response.ok) throw new Error('diagnostic_csrf_unavailable');
    const body = await response.json() as { csrfToken?: unknown };
    if (generation !== this.identityGeneration) throw new Error('diagnostic_identity_changed');
    if (typeof body.csrfToken !== 'string' || !body.csrfToken) throw new Error('diagnostic_csrf_unavailable');
    this.csrfToken = body.csrfToken;
    return body.csrfToken;
  }

  private async flushOnce(): Promise<void> {
    const identity = this.identity;
    const queue = this.queue;
    const generation = this.identityGeneration;
    if (!identity || !queue) return;
    for (const event of queue.pending()) {
      if (identity !== this.identity || queue !== this.queue || generation !== this.identityGeneration) return;
      try {
        const csrfToken = await this.csrf(generation);
        if (identity !== this.identity || queue !== this.queue || generation !== this.identityGeneration) return;
        const cookie = await this.cookieHeader();
        if (identity !== this.identity || queue !== this.queue || generation !== this.identityGeneration) return;
        const controller = new AbortController();
        this.activeAbort = controller;
        const response = await this.options.session.fetch(`${this.origin}/api/team/errors/report`, {
          method: 'POST',
          headers: {
            accept: 'application/json', 'content-type': 'application/json',
            cookie, origin: this.origin,
            'x-csrf-token': csrfToken,
            'x-creative-studio-diagnostic-owner': identity,
            'x-creative-studio-client-version': event.stage === 'client_ui' ? this.options.clientVersion : event.clientVersion,
            'x-creative-studio-client-api': '1',
          },
          body: JSON.stringify({
            ...reportBody(event),
            ...(event.stage === 'client_ui' && event.clientVersion !== this.options.clientVersion
              ? { capturedClientVersion: event.clientVersion === 'unknown' ? null : event.clientVersion } : {}),
          }),
          credentials: 'include', cache: 'no-store', redirect: 'error',
          signal: controller.signal,
        });
        if (this.activeAbort === controller) this.activeAbort = null;
        if (response.ok) {
          queue.acknowledge(event.clientEventId);
        } else if (response.status === 401 || response.status === 403) {
          if (generation === this.identityGeneration) this.csrfToken = null;
          return;
        } else if (response.status === 400 || response.status === 409 || response.status === 422) {
          // A permanently invalid local row must not block later valid events.
          queue.acknowledge(event.clientEventId);
        }
        if (identity !== this.identity || queue !== this.queue || generation !== this.identityGeneration) return;
      } catch {
        this.activeAbort = null;
        return;
      }
    }
  }

  async flush(): Promise<void> {
    if (this.flushing) {
      this.flushAgain = true;
      return this.flushing;
    }
    const flushing = (async () => {
      do {
        this.flushAgain = false;
        await this.flushOnce();
      } while (this.flushAgain);
    })().finally(() => {
      this.activeAbort = null;
      this.flushing = null;
    });
    this.flushing = flushing;
    return flushing;
  }
}

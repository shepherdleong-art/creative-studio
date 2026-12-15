export const CLIENT_UI_OPERATION_EVENT = 'creative-studio:client-ui-operation';
export const CLIENT_UI_OPERATION_TTL_MS = 4_000;

export interface ClientUiStepTransition {
  transitionId: string;
  complete(): void;
}

function transitionId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `transition-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

function emit(action: 'begin' | 'end', id: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(CLIENT_UI_OPERATION_EVENT, {
    detail: {
      version: 1,
      action,
      operation: 'switch_step',
      transitionId: id,
    },
  }));
}

/** Only ProjectDetailPage.goTab may begin this transition. */
export function beginClientUiStepSwitch(): ClientUiStepTransition {
  const id = transitionId();
  emit('begin', id);
  let completed = false;
  return {
    transitionId: id,
    complete() {
      if (completed) return;
      completed = true;
      emit('end', id);
    },
  };
}

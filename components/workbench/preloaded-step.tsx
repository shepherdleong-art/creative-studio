'use client';

import { createElement, lazy, Suspense, useState, type ComponentType, type ReactNode } from 'react';

export function definePreloadedStep<Props extends object>(
  load: () => Promise<{ default: ComponentType<Props> }>,
  renderLoading?: (props: Props) => ReactNode,
) {
  let loaded: ComponentType<Props> | undefined;
  let pending: ReturnType<typeof load> | undefined;
  const preload = () => {
    pending ??= load().then((module) => {
      loaded = module.default;
      return module;
    }).catch((error: unknown) => {
      pending = undefined;
      throw error;
    });
    return pending;
  };
  const LazyStep = lazy(preload);

  function PreloadedStep(props: Props) {
    // Keep the same component type after mounting so a pending download cannot
    // replace an already mounted editor and discard its local state.
    const [Step] = useState<ComponentType<Props>>(() => loaded ?? LazyStep);
    return <Suspense fallback={renderLoading?.(props)}>{createElement(Step, props)}</Suspense>;
  }

  return { Component: PreloadedStep, preload };
}

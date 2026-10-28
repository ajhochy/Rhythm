import type { RendererGateway } from './index';

/**
 * Resolves once the engine bounce window after mount has passed and one health probe has run.
 * Never rejects: a reload while the engine restarts must not surface an unhandled renderer error,
 * and a create that awaits it then reports its own failure instead of a stale health probe.
 */
export function engineSettled(health: Pick<RendererGateway['health'], 'engine'>, delayMs = 2_200): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs))
    .then(() => health.engine())
    .then(() => undefined, () => undefined);
}

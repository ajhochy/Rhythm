import type { ColonyThread } from './model';

/**
 * The inspector's Archive/Restore act on Bot Crossing's own mark, not the harness's. When main supplies
 * that durable mark (`colonyArchived`), it decides `archived`; otherwise the harness flag stands.
 */
export function withColonyArchive(thread: ColonyThread): ColonyThread {
  return typeof thread.colonyArchived === 'boolean' ? { ...thread, archived: thread.colonyArchived } : thread;
}

import { IndexerError } from '../indexer/client.ts';
import type {
  FailureKind,
  SyncProgress,
  SyncReport,
  SyncSink,
  TrackedGame,
} from '../sync/cycle.ts';
import { LC_RELEASES_LIMIT, type LcClient } from './client.ts';
import { lcGameToThread } from './schemas.ts';

//? On ne remonte pas `v1/releases` plus loin : le cron passe au moins une fois par jour, et chaque
//? page coûte une requête du quota. Un jeu changé pendant une panne plus longue sera rattrapé à sa
//? prochaine version, ou par une actualisation manuelle.
export const LC_LOOKBACK_SECONDS = 7 * 86_400;

export interface LcSyncOptions {
  client: LcClient;
  sink: SyncSink;
  signal?: AbortSignal;
  onProgress?: (progress: SyncProgress) => void;
  now?: () => number;
}

const failureOf = (error: unknown): { kind: FailureKind; message: string } =>
  error instanceof IndexerError
    ? { kind: error.kind, message: error.message }
    : { kind: 'network', message: String(error) };

/**
 * Équivalent LewdCorner du flux `/fast` puis `/full` :
 * 1. `v1/releases` depuis le plus ancien `last_change` connu (borné à 7 jours), pour repérer les
 *    jeux suivis dont une version est arrivée depuis ;
 * 2. `v1/game` pour ceux-là et pour les jeux jamais synchronisés.
 * Le client espace déjà les requêtes : tout est séquentiel.
 */
export const runLcSync = async (
  games: readonly TrackedGame[],
  { client, sink, signal, onProgress, now = Date.now }: LcSyncOptions,
): Promise<SyncReport> => {
  const startedAt = now();
  const known = new Map(games.map((g) => [g.id, g.lastChange]));
  const progress: SyncProgress = {
    total: known.size,
    checked: 0,
    changed: 0,
    fullDone: 0,
  };
  const counters = { updated: 0, unchanged: 0, notFound: 0, failed: 0 };
  const emit = () => onProgress?.({ ...progress });
  const fail = async (id: number, kind: FailureKind, message: string) => {
    counters.failed++;
    await sink.onFailure({ id, kind, message });
  };

  //? Jeu à récupérer → `last_change` à écrire si `v1/game` n'en donne pas.
  const toFetch = new Map<number, number | null>();
  const synced: number[] = [];
  for (const [id, lastChange] of known) {
    if (lastChange === null) toFetch.set(id, null);
    else synced.push(id);
  }

  if (synced.length > 0) {
    const oldest = Math.min(...synced.map((id) => known.get(id) ?? 0));
    let since = Math.max(
      oldest,
      Math.floor(startedAt / 1000) - LC_LOOKBACK_SECONDS,
    );
    let polled = false;
    let pollError: unknown = null;
    try {
      while (!signal?.aborted) {
        const page = await client.releases(since, signal);
        for (const release of page.items) {
          const lastChange = known.get(release.thread_id);
          if (
            lastChange !== undefined &&
            lastChange !== null &&
            release.on_lc_at > lastChange
          ) {
            toFetch.set(
              release.thread_id,
              Math.max(release.on_lc_at, toFetch.get(release.thread_id) ?? 0),
            );
          }
        }
        //? Une page pleine signifie que d'autres versions attendent.
        if (page.items.length < LC_RELEASES_LIMIT || page.next <= since) {
          polled = true;
          break;
        }
        since = page.next;
      }
    } catch (error) {
      pollError = error;
    }

    if (!polled) {
      //? Liste des versions incomplète : impossible de savoir qui a changé, tous ces jeux échouent.
      const { kind, message } = pollError
        ? failureOf(pollError)
        : { kind: 'aborted' as const, message: 'Cycle interrompu' };
      for (const id of synced) {
        toFetch.delete(id);
        await fail(id, signal?.aborted ? 'aborted' : kind, message);
      }
    } else {
      const unchanged = synced.filter((id) => !toFetch.has(id));
      if (unchanged.length > 0) {
        counters.unchanged += unchanged.length;
        await sink.onUnchanged(unchanged);
      }
    }
    progress.checked += synced.length;
  }
  progress.changed = toFetch.size;
  emit();

  for (const [id, hint] of toFetch) {
    try {
      if (signal?.aborted) {
        await fail(id, 'aborted', 'Cycle interrompu');
        continue;
      }
      const game = await client.game(id, signal);
      const lastChange = game.on_lc_at > 0 ? game.on_lc_at : hint;
      await sink.onUpdate({ id, lastChange, thread: lcGameToThread(game) });
      counters.updated++;
    } catch (error) {
      if (error instanceof IndexerError && error.kind === 'not_found') {
        counters.notFound++;
        await sink.onNotFound({ id, lastChange: known.get(id) ?? null });
      } else {
        const { kind, message } = failureOf(error);
        await fail(id, signal?.aborted ? 'aborted' : kind, message);
      }
    } finally {
      if (known.get(id) === null) progress.checked++;
      progress.fullDone++;
      emit();
    }
  }

  return {
    ...progress,
    ...counters,
    aborted: signal?.aborted ?? false,
    durationMs: now() - startedAt,
  };
};

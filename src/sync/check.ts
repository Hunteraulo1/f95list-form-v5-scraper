import type { IndexerClient } from '../indexer/client.ts';
import type { Thread } from '../indexer/schemas.ts';
import type { LcClient } from '../lewdcorner/client.ts';
import { runLcSync } from '../lewdcorner/cycle.ts';
import { type ThreadStatus, threadStatus } from '../mapping.ts';
import {
  type FailureKind,
  runSync,
  type SyncSink,
  type TrackedGame,
} from './cycle.ts';

/** `F95zone` passe par l'API de F95Checker, `LewdCorner` par celle de LewdCorner. */
export type Origin = 'F95zone' | 'LewdCorner';
export const ORIGINS = ['F95zone', 'LewdCorner'] as const;

export interface CheckedThread extends TrackedGame {
  origin: Origin;
}

export type CheckResult = { origin: Origin } & (
  | {
      id: number;
      result: 'changed';
      lastChange: number;
      //? Libellé de `thread.status`, `null` si l'API renvoie un statut inconnu.
      status: ThreadStatus | null;
      thread: Thread;
    }
  //? `lastChange` est celui fourni par l'appelant : rien n'a bougé depuis.
  | { id: number; result: 'unchanged'; lastChange: number }
  //? Thread supprimé, privé ou déplacé (ou invisible pour la clé LewdCorner) : c'est à
  //? l'appelant de décider quoi en faire.
  | { id: number; result: 'not_found' }
  | {
      id: number;
      result: 'failed';
      //? `unsupported_origin` : thread LewdCorner alors qu'aucune clé n'est configurée.
      kind: FailureKind | 'unsupported_origin';
      message: string;
    }
);

const keyOf = (origin: Origin, id: number) => `${origin}:${id}`;

/**
 * Vérifie un lot de threads sans rien écrire : même flux que le cycle de synchro (`/fast` puis
 * `/full` pour F95zone, `v1/releases` puis `v1/game` pour LewdCorner), mais les résultats sont
 * renvoyés à l'appelant, qui stocke lui-même `lastChange`. Un `lastChange` nul force la
 * récupération complète. Les deux origines sont traitées en parallèle ; les résultats suivent
 * l'ordre reçu, doublons retirés.
 */
export const checkThreads = async (
  threads: readonly CheckedThread[],
  {
    client,
    lcClient,
    fullConcurrency,
    signal,
  }: {
    client: IndexerClient;
    /** Absent : les threads LewdCorner échouent en `unsupported_origin`. */
    lcClient?: LcClient;
    fullConcurrency: number;
    signal?: AbortSignal;
  },
): Promise<CheckResult[]> => {
  //? Comme avant LewdCorner : un doublon garde la place du premier et le `lastChange` du dernier.
  const known = new Map<string, CheckedThread>();
  for (const thread of threads)
    known.set(keyOf(thread.origin, thread.id), thread);
  const results = new Map<string, CheckResult>();
  const tracked = (origin: Origin) =>
    [...known.values()]
      .filter((t) => t.origin === origin)
      .map(({ id, lastChange }) => ({ id, lastChange }));

  const sinkFor = (origin: Origin): SyncSink => ({
    onUpdate({ id, lastChange, thread }) {
      //? Toujours renseigné ici : `lastChange` n'est nul qu'avec la source `raw` de F95Checker,
      //? ou si LewdCorner ne donne pas de date d'arrivée.
      if (lastChange === null) {
        results.set(keyOf(origin, id), {
          origin,
          id,
          result: 'failed',
          kind: 'invalid_timestamp',
          message: `Pas de date de changement pour ${id}`,
        });
        return;
      }
      results.set(keyOf(origin, id), {
        origin,
        id,
        result: 'changed',
        lastChange,
        status: threadStatus(thread.status),
        thread,
      });
    },
    onUnchanged(ids) {
      for (const id of ids) {
        results.set(keyOf(origin, id), {
          origin,
          id,
          result: 'unchanged',
          lastChange: known.get(keyOf(origin, id))?.lastChange ?? 0,
        });
      }
    },
    onNotFound({ id }) {
      results.set(keyOf(origin, id), { origin, id, result: 'not_found' });
    },
    onFailure({ id, kind, message }) {
      results.set(keyOf(origin, id), {
        origin,
        id,
        result: 'failed',
        kind,
        message,
      });
    },
  });

  const lcThreads = tracked('LewdCorner');
  if (!lcClient) {
    for (const { id } of lcThreads) {
      results.set(keyOf('LewdCorner', id), {
        origin: 'LewdCorner',
        id,
        result: 'failed',
        kind: 'unsupported_origin',
        message: 'LewdCorner non configuré (LC_API_KEY absente)',
      });
    }
  }

  await Promise.all([
    runSync(tracked('F95zone'), {
      client,
      fullConcurrency,
      signal,
      sink: sinkFor('F95zone'),
    }),
    lcClient && lcThreads.length > 0
      ? runLcSync(lcThreads, {
          client: lcClient,
          signal,
          sink: sinkFor('LewdCorner'),
        })
      : null,
  ]);

  return [...known.entries()].map(
    ([key, { origin, id }]) =>
      results.get(key) ?? {
        origin,
        id,
        result: 'failed',
        kind: 'aborted',
        message: 'Vérification interrompue',
      },
  );
};

import type { GameRepository, Origin } from '../db/games.ts';
import type { IndexerClient } from '../indexer/client.ts';
import type { Thread } from '../indexer/schemas.ts';
import type { LcClient } from '../lewdcorner/client.ts';
import { lcGameToThread } from '../lewdcorner/schemas.ts';
import { fetchLatest } from './latest.ts';

export type RefreshResult =
  | {
      ok: true;
      gameId: number;
      origin: Origin;
      threadId: number;
      lastChange: number | null;
      nameUpdated: boolean;
      /** Lignes `game` et `game_edition` touchées. */
      games: number;
      editions: number;
      thread: Thread;
    }
  | {
      ok: false;
      reason: 'game_not_found' | 'unsupported_origin' | 'no_thread';
    };

export interface RefreshDeps {
  repository: GameRepository;
  client: IndexerClient;
  /** Absent : les jeux LewdCorner ne sont pas pris en charge (pas de clé d'API). */
  lcClient?: LcClient;
}

/** L'origine est synchronisable : F95zone toujours, LewdCorner si une clé d'API est configurée. */
export const isSupported = (
  deps: Pick<RefreshDeps, 'lcClient'>,
  origin: string,
): origin is Origin =>
  origin === 'F95zone' ||
  (origin === 'LewdCorner' && deps.lcClient !== undefined);

/**
 * Donnée fraîche d'un thread, selon son origine. `null` si l'origine n'est pas prise en charge.
 * Sert à l'actualisation manuelle et à l'aperçu d'un nouveau jeu.
 */
export const fetchThread = async (
  deps: Pick<RefreshDeps, 'client' | 'lcClient'>,
  origin: string,
  threadId: number,
): Promise<{ lastChange: number | null; thread: Thread } | null> => {
  if (origin === 'F95zone') return fetchLatest(deps.client, threadId);
  if (origin === 'LewdCorner' && deps.lcClient) {
    const game = await deps.lcClient.game(threadId);
    return {
      lastChange: game.on_lc_at > 0 ? game.on_lc_at : null,
      thread: lcGameToThread(game),
    };
  }
  return null;
};

/**
 * Actualisation manuelle d'un jeu, sans comparer au `last_change` connu. `updateName` est faux
 * pour un jeu existant (le nom a pu être corrigé à la main) et vrai pour un nouveau jeu.
 */
export const refreshGame = async (
  deps: RefreshDeps,
  gameId: number,
  { updateName }: { updateName: boolean },
): Promise<RefreshResult> => {
  const game = await deps.repository.findGame(gameId);
  if (!game) return { ok: false, reason: 'game_not_found' };
  const { origin, threadId } = game;
  if (!isSupported(deps, origin))
    return { ok: false, reason: 'unsupported_origin' };
  if (threadId === null) return { ok: false, reason: 'no_thread' };

  const latest = await fetchThread(deps, origin, threadId);
  if (!latest) return { ok: false, reason: 'unsupported_origin' };

  const result = await deps.repository.applyThread({
    origin,
    threadId,
    lastChange: latest.lastChange,
    thread: latest.thread,
    updateName,
  });

  return {
    ok: true,
    gameId,
    origin,
    threadId,
    lastChange: latest.lastChange,
    nameUpdated: updateName && latest.thread.name !== '',
    ...result,
    thread: latest.thread,
  };
};

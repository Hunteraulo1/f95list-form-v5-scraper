import { randomUUID } from 'node:crypto';
import type { Origin } from '../db/games.ts';
import type { LcClient } from '../lewdcorner/client.ts';
import { runLcSync } from '../lewdcorner/cycle.ts';
import type { Logger } from '../logger.ts';
import {
  runSync,
  type SyncOptions,
  type SyncProgress,
  type SyncReport,
  type SyncSink,
  type SyncSource,
  type TrackedGame,
} from './cycle.ts';

/** Totaux du cycle, et détail par origine synchronisée. */
export interface CycleReport extends SyncReport {
  byOrigin: Partial<Record<Origin, SyncReport>>;
}

export type SyncStatus =
  | {
      state: 'idle';
      lastReport: CycleReport | null;
      lastError: string | null;
    }
  | {
      state: 'running';
      runId: string;
      scope: string;
      startedAt: number;
      progress: SyncProgress;
      lastReport: CycleReport | null;
    };

type RunOptions = Omit<
  SyncOptions,
  'signal' | 'onProgress' | 'sink' | 'source'
> & {
  /** Un sink par cycle et par origine, pour que chaque log porte le `runId` du cycle. */
  sinkFor: (run: { runId: string; origin: Origin }) => SyncSink;
  /** Absent : les jeux LewdCorner ne sont pas synchronisés (pas de clé d'API). */
  lcClient?: LcClient;
};

const sumProgress = (parts: readonly SyncProgress[]): SyncProgress => ({
  total: parts.reduce((n, p) => n + p.total, 0),
  checked: parts.reduce((n, p) => n + p.checked, 0),
  changed: parts.reduce((n, p) => n + p.changed, 0),
  fullDone: parts.reduce((n, p) => n + p.fullDone, 0),
});

const mergeReports = (
  byOrigin: Partial<Record<Origin, SyncReport>>,
): CycleReport => {
  const reports = Object.values(byOrigin);
  return {
    ...sumProgress(reports),
    updated: reports.reduce((n, r) => n + r.updated, 0),
    unchanged: reports.reduce((n, r) => n + r.unchanged, 0),
    notFound: reports.reduce((n, r) => n + r.notFound, 0),
    failed: reports.reduce((n, r) => n + r.failed, 0),
    aborted: reports.some((r) => r.aborted),
    durationMs: Math.max(0, ...reports.map((r) => r.durationMs)),
    byOrigin,
  };
};

//? `success` : rien à signaler. `partial` : au moins un jeu en échec ou introuvable.
//? `aborted` : arrêt demandé (redéploiement). `failed` : le cycle lui-même a planté.
export const outcomeOf = (
  report: Pick<SyncReport, 'failed' | 'notFound' | 'aborted'>,
) =>
  report.aborted
    ? 'aborted'
    : report.failed > 0 || report.notFound > 0
      ? 'partial'
      : 'success';

/**
 * Garantit un seul cycle à la fois, donc jamais deux `/fast` en parallèle (contrainte de WillyJL).
 * Le verrou est en mémoire : le service doit tourner en une seule instance.
 */
export const createSyncController = (options: RunOptions, logger: Logger) => {
  let running: {
    runId: string;
    scope: string;
    startedAt: number;
    progress: SyncProgress;
    abort: AbortController;
    done: Promise<void>;
  } | null = null;
  let lastReport: CycleReport | null = null;
  let lastError: string | null = null;

  return {
    /**
     * `false` si un cycle est déjà en cours. Les jeux F95zone et LewdCorner sont traités en
     * parallèle : ce sont deux API distinctes, chacune avec ses propres limites.
     */
    start(
      games: readonly TrackedGame[],
      {
        scope,
        source = 'fast',
        lcGames = [],
      }: {
        scope: string;
        source?: SyncSource;
        lcGames?: readonly TrackedGame[];
      },
    ): boolean {
      if (running) return false;

      const { sinkFor, lcClient, ...syncOptions } = options;
      const withLc = lcClient !== undefined && lcGames.length > 0;
      const runId = randomUUID();
      const abort = new AbortController();
      const parts: Partial<Record<Origin, SyncProgress>> = {
        F95zone: { total: games.length, checked: 0, changed: 0, fullDone: 0 },
        ...(withLc && {
          LewdCorner: {
            total: lcGames.length,
            checked: 0,
            changed: 0,
            fullDone: 0,
          },
        }),
      };
      const state = {
        runId,
        scope,
        startedAt: Date.now(),
        progress: sumProgress(Object.values(parts)),
        abort,
        done: Promise.resolve(),
      };
      const track = (origin: Origin) => (progress: SyncProgress) => {
        parts[origin] = progress;
        state.progress = sumProgress(Object.values(parts));
      };
      running = state;
      lastError = null;
      logger.info(
        {
          event: 'sync.started',
          runId,
          scope,
          source,
          total: state.progress.total,
          byOrigin: Object.fromEntries(
            Object.entries(parts).map(([origin, p]) => [origin, p.total]),
          ),
        },
        'cycle démarré',
      );

      const tasks: Promise<[Origin, SyncReport]>[] = [
        runSync(games, {
          ...syncOptions,
          source,
          sink: sinkFor({ runId, origin: 'F95zone' }),
          signal: abort.signal,
          onProgress: track('F95zone'),
        }).then((report) => ['F95zone', report]),
      ];
      if (withLc) {
        tasks.push(
          runLcSync(lcGames, {
            client: lcClient,
            sink: sinkFor({ runId, origin: 'LewdCorner' }),
            signal: abort.signal,
            onProgress: track('LewdCorner'),
          }).then((report) => ['LewdCorner', report]),
        );
      }

      state.done = Promise.all(tasks)
        .then((reports) => {
          const report = mergeReports(Object.fromEntries(reports));
          lastReport = report;
          const outcome = outcomeOf(report);
          logger[outcome === 'success' ? 'info' : 'warn'](
            { event: 'sync.finished', runId, scope, outcome, ...report },
            `cycle terminé (${outcome})`,
          );
        })
        .catch((error) => {
          lastError = String(error);
          logger.error(
            {
              event: 'sync.finished',
              runId,
              scope,
              outcome: 'failed',
              err: error,
            },
            'cycle interrompu par une erreur',
          );
        })
        .finally(() => {
          running = null;
        });
      return true;
    },

    status(): SyncStatus {
      return running
        ? {
            state: 'running',
            runId: running.runId,
            scope: running.scope,
            startedAt: running.startedAt,
            progress: running.progress,
            lastReport,
          }
        : { state: 'idle', lastReport, lastError };
    },

    /** Attend la fin du cycle en cours, sans l'interrompre. */
    async whenIdle() {
      await running?.done;
    },

    /** Arrêt propre (SIGTERM au redéploiement) : interrompt le cycle puis attend qu'il se termine. */
    async stop() {
      running?.abort.abort();
      await running?.done;
    },
  };
};

export type SyncController = ReturnType<typeof createSyncController>;

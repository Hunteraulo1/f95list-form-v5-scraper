import { Hono } from 'hono';
import { bearerAuth } from 'hono/bearer-auth';
import { HTTPException } from 'hono/http-exception';
import { routePath } from 'hono/route';
import * as v from 'valibot';
import { type IndexerClient, IndexerError } from '../indexer/client.ts';
import type { LcClient } from '../lewdcorner/client.ts';
import { lcGameToThread } from '../lewdcorner/schemas.ts';
import type { Logger } from '../logger.ts';
import { threadStatus } from '../mapping.ts';
import { checkThreads, ORIGINS, type Origin } from '../sync/check.ts';
import { fetchLatest } from '../sync/latest.ts';

//? Au-delà, une requête dépasse la minute (5 paquets `/fast` de 10, à la file) : à l'appelant
//? de découper.
export const CHECK_MAX_THREADS = 50;

//? Ids de thread : entiers positifs, 999 999 au plus sur F95zone (limite de l'API de F95Checker).
const F95_THREAD_ID_MAX = 999_999;
const threadId = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(1),
  v.maxValue(99_999_999),
);
const origin = v.optional(v.picklist(ORIGINS), 'F95zone');
const fitsOrigin = (t: { id: number; origin: Origin }) =>
  t.origin !== 'F95zone' || t.id <= F95_THREAD_ID_MAX;

const threadIdParam = v.pipe(
  v.string(),
  v.regex(/^\d+$/),
  v.transform(Number),
  threadId,
);

const checkBodySchema = v.object({
  threads: v.pipe(
    v.array(
      v.pipe(
        v.object({
          id: threadId,
          //? `F95zone` par défaut.
          origin,
          //? Timestamp renvoyé par un précédent appel. Absent ou nul : thread jamais vérifié,
          //? récupération complète forcée.
          lastChange: v.optional(
            v.nullable(v.pipe(v.number(), v.integer(), v.minValue(1))),
            null,
          ),
        }),
        v.check((t) => fitsOrigin(t), 'Id de thread F95zone invalide'),
      ),
    ),
    v.minLength(1),
    v.maxLength(CHECK_MAX_THREADS),
  ),
});

export interface AppDeps {
  client: IndexerClient;
  /** Absent : les threads LewdCorner ne sont pas pris en charge (pas de clé d'API). */
  lcClient?: LcClient;
  fullConcurrency: number;
  authToken: string;
  logger: Logger;
}

export const createApp = ({
  client,
  lcClient,
  fullConcurrency,
  authToken,
  logger,
}: AppDeps) => {
  const app = new Hono();

  //? Journal d'accès : qui appelle quoi, avec quel résultat et en combien de temps. Le healthcheck
  //? (toutes les 30 s) est exclu pour ne pas noyer les logs.
  app.use('*', async (c, next) => {
    const startedAt = performance.now();
    await next();
    if (c.req.path === '/health') return;

    const status = c.res.status;
    logger[status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info'](
      {
        event: 'http.request',
        method: c.req.method,
        path: c.req.path,
        route: routePath(c, -1),
        status,
        durationMs: Math.round(performance.now() - startedAt),
      },
      `${c.req.method} ${c.req.path} ${status}`,
    );
  });

  //? Healthcheck Coolify : sans authentification.
  app.get('/health', (c) => c.json({ status: 'ok' }));

  app.use('/threads/*', bearerAuth({ token: authToken }));

  //? Remplace `checker.php` pour l'auto-check de f95-france : rien n'est écrit, l'appelant
  //? conserve `lastChange` et le renvoie au passage suivant pour éviter les `/full` inutiles.
  app.post('/threads/check', async (c) => {
    const body = v.safeParse(
      checkBodySchema,
      await c.req.json().catch(() => ({})),
    );
    if (!body.success) {
      return c.json(
        { error: 'invalid_body', issues: v.flatten(body.issues) },
        400,
      );
    }

    const results = await checkThreads(body.output.threads, {
      client,
      lcClient,
      fullConcurrency,
      //? L'appelant a abandonné : inutile de continuer à solliciter l'API.
      signal: c.req.raw.signal,
    });
    const count = (result: string) =>
      results.filter((r) => r.result === result).length;
    logger.info(
      {
        event: 'threads.checked',
        total: results.length,
        changed: count('changed'),
        unchanged: count('unchanged'),
        notFound: count('not_found'),
        failed: count('failed'),
      },
      `${results.length} threads vérifiés`,
    );
    return c.json({ results });
  });

  //? Données fraîches d'un thread (ajout d'un jeu, scrape manuel), sans comparer à un `lastChange`.
  //? `?origin=LewdCorner` pour un thread LewdCorner (`F95zone` par défaut).
  app.get('/threads/:threadId', async (c) => {
    const id = v.safeParse(threadIdParam, c.req.param('threadId'));
    const from = v.safeParse(origin, c.req.query('origin'));
    if (
      !id.success ||
      !from.success ||
      !fitsOrigin({ id: id.output, origin: from.output })
    ) {
      return c.json({ error: 'invalid_request' }, 400);
    }

    if (from.output === 'LewdCorner') {
      if (!lcClient) return c.json({ error: 'unsupported_origin' }, 422);
      const game = await lcClient.game(id.output);
      const thread = lcGameToThread(game);
      return c.json({
        threadId: id.output,
        origin: from.output,
        lastChange: game.on_lc_at,
        status: threadStatus(thread.status),
        thread,
      });
    }

    const { lastChange, thread } = await fetchLatest(client, id.output);
    return c.json({
      threadId: id.output,
      origin: from.output,
      lastChange,
      status: threadStatus(thread.status),
      thread,
    });
  });

  app.onError((error, c) => {
    //? Le contrôle du token (401) est lancé comme une HTTPException : on la laisse passer telle quelle.
    if (error instanceof HTTPException) return error.getResponse();
    if (error instanceof IndexerError) {
      if (error.kind === 'not_found') {
        return c.json({ error: 'thread_not_found' }, 404);
      }
      logger.warn(
        { event: 'indexer.error', kind: error.kind, reason: error.message },
        'erreur de l’API distante',
      );
      return c.json({ error: error.kind, message: error.message }, 502);
    }
    logger.error(
      { event: 'http.unexpected_error', err: error },
      'erreur inattendue',
    );
    return c.json({ error: 'internal_error' }, 500);
  });

  return app;
};

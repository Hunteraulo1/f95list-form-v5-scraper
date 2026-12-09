import { describe, expect, test } from 'bun:test';
import * as v from 'valibot';
import { type IndexerClient, IndexerError } from '../src/indexer/client.ts';
import { threadSchema } from '../src/indexer/schemas.ts';
import type { LcClient } from '../src/lewdcorner/client.ts';
import { lcGameSchema } from '../src/lewdcorner/schemas.ts';
import { CHECK_MAX_THREADS, createApp } from '../src/server/app.ts';
import { captureLogger, fixture } from './helpers.ts';

const TOKEN = 'a-token-of-16-chars+';
const TS = 1782662170;
const gameThread = v.parse(threadSchema, fixture('full-game'));
const lcGame = v.parse(lcGameSchema, fixture('lc-game'));

const setup = (
  overrides: { client?: Partial<IndexerClient>; lcClient?: LcClient } = {},
) => {
  const calls = { fast: [] as number[][], full: [] as number[] };
  const client: IndexerClient = {
    fast: async (ids) => {
      calls.fast.push(ids);
      return new Map(ids.map((id) => [id, TS]));
    },
    full: async (id) => {
      calls.full.push(id);
      return gameThread;
    },
    raw: async () => gameThread,
    ...overrides.client,
  };
  const captured = captureLogger();
  return {
    calls,
    captured,
    app: createApp({
      client,
      lcClient: overrides.lcClient,
      fullConcurrency: 2,
      authToken: TOKEN,
      logger: captured.logger,
    }),
  };
};

type App = ReturnType<typeof setup>['app'];

const call = (
  app: App,
  method: string,
  path: string,
  body?: unknown,
  token: string | null = TOKEN,
) =>
  app.request(path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

// biome-ignore lint/suspicious/noExplicitAny: corps JSON lus nettement plus simplement en test
type Results = { results: Record<string, any>[] };

describe('authentification', () => {
  test('/health ne demande pas de token', async () => {
    const { app } = setup();
    expect((await app.request('/health')).status).toBe(200);
  });

  test('toutes les autres routes refusent une requête sans bon token', async () => {
    const { app } = setup();
    const routes: [string, string][] = [
      ['POST', '/threads/check'],
      ['GET', '/threads/1000'],
    ];

    for (const [method, path] of routes) {
      expect((await call(app, method, path, undefined, null)).status).toBe(401);
      expect((await call(app, method, path, undefined, 'mauvais')).status).toBe(
        401,
      );
    }
  });
});

describe('POST /threads/check', () => {
  test('appelle /full seulement pour les threads nouveaux ou modifiés', async () => {
    const { app, calls } = setup();

    const response = await call(app, 'POST', '/threads/check', {
      threads: [
        { id: 1, lastChange: TS },
        { id: 2, lastChange: TS - 1 },
        { id: 3 },
      ],
    });
    const { results } = (await response.json()) as Results;

    expect(response.status).toBe(200);
    expect(calls.full.sort()).toEqual([2, 3]);
    expect(results.map((r) => [r.id, r.result])).toEqual([
      [1, 'unchanged'],
      [2, 'changed'],
      [3, 'changed'],
    ]);
    expect(results[0]).toEqual({
      origin: 'F95zone',
      id: 1,
      result: 'unchanged',
      lastChange: TS,
    });
    expect(results[1]).toMatchObject({
      lastChange: TS,
      status: 'completed',
      thread: { name: 'Homeless School Girl' },
    });
  });

  test('renvoie les threads supprimés et les échecs sans faire échouer le lot', async () => {
    const { app } = setup({
      client: {
        full: async (id) => {
          if (id === 2) throw new IndexerError('not_found', 'THREAD_MISSING');
          if (id === 3) throw new IndexerError('network', 'timeout');
          return gameThread;
        },
      },
    });

    const response = await call(app, 'POST', '/threads/check', {
      threads: [{ id: 1 }, { id: 2 }, { id: 3 }],
    });
    const { results } = (await response.json()) as Results;

    expect(response.status).toBe(200);
    expect(results.map((r) => r.result)).toEqual([
      'changed',
      'not_found',
      'failed',
    ]);
    expect(results[2]).toMatchObject({ kind: 'network', message: 'timeout' });
  });

  test('un /fast en échec marque tout son paquet en échec', async () => {
    const { app } = setup({
      client: {
        fast: async () => {
          throw new IndexerError('http', 'HTTP 503');
        },
      },
    });

    const response = await call(app, 'POST', '/threads/check', {
      threads: [{ id: 1, lastChange: TS }, { id: 2 }],
    });
    const { results } = (await response.json()) as Results;

    expect(results.map((r) => [r.result, r.kind])).toEqual([
      ['failed', 'http'],
      ['failed', 'http'],
    ]);
  });

  test('ignore les doublons et garde l’ordre reçu', async () => {
    const { app, calls } = setup();

    const response = await call(app, 'POST', '/threads/check', {
      threads: [{ id: 5 }, { id: 4 }, { id: 5 }],
    });
    const { results } = (await response.json()) as Results;

    expect(results.map((r) => r.id)).toEqual([5, 4]);
    expect(calls.fast).toEqual([[5, 4]]);
  });

  test('refuse un corps invalide, vide ou trop gros', async () => {
    const { app, calls } = setup();
    const tooMany = Array.from({ length: CHECK_MAX_THREADS + 1 }, (_, i) => ({
      id: i + 1,
    }));

    for (const body of [
      undefined,
      { threads: [] },
      { threads: tooMany },
      { threads: [{ id: 0 }] },
      { threads: [{ id: 1, lastChange: 'hier' }] },
    ]) {
      expect((await call(app, 'POST', '/threads/check', body)).status).toBe(
        400,
      );
    }
    expect(calls.fast).toHaveLength(0);
  });
});

describe('GET /threads/:threadId', () => {
  test('renvoie les données fraîches avec le statut converti', async () => {
    const { app } = setup();

    const response = await call(app, 'GET', '/threads/1000');
    const body = (await response.json()) as {
      status: string;
      lastChange: number;
      thread: { name: string };
    };

    expect(response.status).toBe(200);
    expect(body.thread.name).toBe('Homeless School Girl');
    expect(body.status).toBe('completed');
    expect(body.lastChange).toBe(TS);
  });

  test('un thread supprimé renvoie 404', async () => {
    const { app } = setup({
      client: {
        full: async () => {
          throw new IndexerError('not_found', 'THREAD_MISSING');
        },
      },
    });

    expect((await call(app, 'GET', '/threads/1000')).status).toBe(404);
  });

  test('refuse un id de thread invalide', async () => {
    const { app } = setup();

    expect((await call(app, 'GET', '/threads/0')).status).toBe(400);
    expect((await call(app, 'GET', '/threads/1000000')).status).toBe(400);
  });
});

describe('logs', () => {
  test('journal d’accès : méthode, route, statut et durée, sans le healthcheck', async () => {
    const { app, captured } = setup();

    await app.request('/health');
    await call(app, 'GET', '/threads/1000');

    const access = captured.events('http.request');
    expect(access).toHaveLength(1);
    expect(access[0]).toMatchObject({
      log: { level: 'info' },
      message: 'GET /threads/1000 200',
      scraper: {
        method: 'GET',
        path: '/threads/1000',
        route: '/threads/:threadId',
        status: 200,
      },
    });
    expect(typeof access[0]?.scraper.durationMs).toBe('number');
  });

  test('un token refusé est un warn ; une panne de l’API est un 502 en error, avec la cause en warn', async () => {
    const { app, captured } = setup({
      client: {
        fast: async () => {
          throw new IndexerError('network', 'timeout');
        },
      },
    });

    await call(app, 'GET', '/threads/1000', undefined, 'mauvais');
    await call(app, 'GET', '/threads/1000');

    expect(
      captured
        .events('http.request')
        .map((l) => [l.scraper.status, l.log.level]),
    ).toEqual([
      [401, 'warn'],
      [502, 'error'],
    ]);
    expect(captured.events('indexer.error')[0]).toMatchObject({
      log: { level: 'warn' },
      scraper: { kind: 'network' },
    });
  });

  test('une vérification par lot est journalisée avec ses compteurs', async () => {
    const { app, captured } = setup();

    await call(app, 'POST', '/threads/check', {
      threads: [{ id: 1, lastChange: TS }, { id: 2 }],
    });

    expect(captured.events('threads.checked')[0]?.scraper).toMatchObject({
      total: 2,
      changed: 1,
      unchanged: 1,
      notFound: 0,
      failed: 0,
    });
  });
});

describe('doublons', () => {
  test('un doublon garde la place du premier et le lastChange du dernier, comme avant', async () => {
    const { app, calls } = setup();

    const response = await call(app, 'POST', '/threads/check', {
      threads: [
        { id: 1, lastChange: TS - 10 },
        { id: 2, lastChange: TS },
        { id: 1, lastChange: TS },
      ],
    });
    const { results } = (await response.json()) as Results;

    expect(results.map((r) => [r.id, r.result, r.lastChange])).toEqual([
      [1, 'unchanged', TS],
      [2, 'unchanged', TS],
    ]);
    expect(calls.full).toEqual([]);
  });
});

describe('LewdCorner', () => {
  const lc = (paths: string[] = []): LcClient => ({
    releases: async (since) => {
      paths.push(`releases:${since}`);
      return {
        items: [{ thread_id: 14806, version: '0.82', on_lc_at: since + 10 }],
        next: since + 10,
      };
    },
    game: async (id) => {
      paths.push(`game:${id}`);
      return lcGame;
    },
  });

  test('POST /threads/check : chaque origine passe par son API, résultats dans l’ordre reçu', async () => {
    const paths: string[] = [];
    const { app, calls } = setup({ lcClient: lc(paths) });
    const since = Math.floor(Date.now() / 1000) - 3600;

    const response = await call(app, 'POST', '/threads/check', {
      threads: [
        { id: 14806, origin: 'LewdCorner', lastChange: since },
        { id: 1, lastChange: TS },
        { id: 777, origin: 'LewdCorner', lastChange: since },
        // même id qu'un thread F95zone : ce n'est pas un doublon
        { id: 1, origin: 'LewdCorner' },
      ],
    });
    const { results } = (await response.json()) as Results;

    expect(response.status).toBe(200);
    expect(results.map((r) => [r.origin, r.id, r.result])).toEqual([
      ['LewdCorner', 14806, 'changed'],
      ['F95zone', 1, 'unchanged'],
      ['LewdCorner', 777, 'unchanged'],
      ['LewdCorner', 1, 'changed'],
    ]);
    expect(results[0]).toMatchObject({
      lastChange: lcGame.on_lc_at,
      status: 'completed',
      thread: { name: 'Example Game', version: '0.82' },
    });
    expect(calls.fast).toEqual([[1]]);
    expect(paths[0]).toBe(`releases:${since}`);
    expect(paths.slice(1).sort()).toEqual(['game:1', 'game:14806']);
  });

  test('sans clé, les threads LewdCorner échouent sans bloquer les autres', async () => {
    const { app } = setup();

    const response = await call(app, 'POST', '/threads/check', {
      threads: [
        { id: 1, lastChange: TS },
        { id: 2, origin: 'LewdCorner' },
      ],
    });
    const { results } = (await response.json()) as Results;

    expect(results).toEqual([
      { origin: 'F95zone', id: 1, result: 'unchanged', lastChange: TS },
      {
        origin: 'LewdCorner',
        id: 2,
        result: 'failed',
        kind: 'unsupported_origin',
        message: 'LewdCorner non configuré (LC_API_KEY absente)',
      },
    ]);
  });

  test('les ids LewdCorner peuvent dépasser la limite F95zone, pas une origine inconnue', async () => {
    const { app } = setup({ lcClient: lc() });

    const ok = await call(app, 'POST', '/threads/check', {
      threads: [{ id: 1_500_000, origin: 'LewdCorner' }],
    });
    expect(ok.status).toBe(200);
    for (const thread of [{ id: 1_500_000 }, { id: 1, origin: 'F95' }]) {
      const response = await call(app, 'POST', '/threads/check', {
        threads: [thread],
      });
      expect(response.status).toBe(400);
    }
  });

  test('GET /threads/:id?origin=LewdCorner : données fraîches, ou 422 sans clé', async () => {
    const without = setup();
    expect(
      (await call(without.app, 'GET', '/threads/14806?origin=LewdCorner'))
        .status,
    ).toBe(422);

    const { app, calls } = setup({ lcClient: lc() });
    const response = await call(app, 'GET', '/threads/14806?origin=LewdCorner');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      threadId: 14806,
      origin: 'LewdCorner',
      lastChange: lcGame.on_lc_at,
      status: 'completed',
      thread: { name: 'Example Game' },
    });
    expect(calls.fast).toEqual([]);
    expect((await call(app, 'GET', '/threads/14806?origin=autre')).status).toBe(
      400,
    );
  });

  test('un thread LewdCorner introuvable renvoie 404, une clé refusée 502', async () => {
    const failing = (kind: 'not_found' | 'unauthorized') =>
      setup({
        lcClient: {
          ...lc(),
          game: async () => {
            throw new IndexerError(kind, kind);
          },
        },
      }).app;

    expect(
      (await call(failing('not_found'), 'GET', '/threads/9?origin=LewdCorner'))
        .status,
    ).toBe(404);
    const refused = await call(
      failing('unauthorized'),
      'GET',
      '/threads/9?origin=LewdCorner',
    );
    expect(refused.status).toBe(502);
    expect(await refused.json()).toMatchObject({ error: 'unauthorized' });
  });
});

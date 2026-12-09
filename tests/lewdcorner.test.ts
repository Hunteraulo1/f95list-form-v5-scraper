import { describe, expect, test } from 'bun:test';
import * as v from 'valibot';
import { IndexerError } from '../src/indexer/client.ts';
import {
  createLcClient,
  LC_RELEASES_LIMIT,
  type LcClient,
} from '../src/lewdcorner/client.ts';
import { LC_LOOKBACK_SECONDS, runLcSync } from '../src/lewdcorner/cycle.ts';
import {
  type LcGame,
  lcGameSchema,
  lcGameToThread,
} from '../src/lewdcorner/schemas.ts';
import { convertLcTags, tagSlug } from '../src/lewdcorner/tags.ts';
import { threadStatus } from '../src/mapping.ts';
import type { SyncSink } from '../src/sync/cycle.ts';
import { fixture, jsonResponse } from './helpers.ts';

const KEY = `lu6.123.${'a'.repeat(48)}`;
const game = v.parse(lcGameSchema, fixture('lc-game'));

describe('lcGameToThread', () => {
  const statusOf = (patch: Partial<LcGame>) =>
    threadStatus(lcGameToThread({ ...game, ...patch }).status);

  test('reprend les champs utiles au format Thread', () => {
    expect(lcGameToThread(game)).toMatchObject({
      name: 'Example Game',
      version: '0.82',
      developer: 'Example Studio',
      lastUpdated: 1796815915,
      score: 4.25,
      votes: 12,
      imageUrl: game.cover,
      description: 'Overview: an example game.',
      downloads: [],
      reviews: [],
    });
  });

  test('statut tiré des préfixes, « en cours » sans préfixe de statut', () => {
    expect(statusOf({})).toBe('completed');
    expect(statusOf({ prefixes: ['On Hold'] })).toBe('on_hold');
    expect(statusOf({ prefixes: ['Abandoned'] })).toBe('abandoned');
    expect(statusOf({ prefixes: ["Ren'Py"], abandoned: true })).toBe(
      'abandoned',
    );
    expect(statusOf({ prefixes: ["Ren'Py", 'VN'] })).toBe('in_progress');
  });

  test('les valeurs vides ou inconnues ne remplacent rien', () => {
    const thread = lcGameToThread({
      ...game,
      cover: '',
      version: '',
      developer: '',
      on_lc_at: 0,
    });
    expect(thread.imageUrl).toBeNull();
    expect(thread.version).toBeNull();
    expect(thread.developer).toBeNull();
    expect(thread.lastUpdated).toBe(game.released_at);
  });
});

describe('convertLcTags', () => {
  test('slug XenForo d’un libellé', () => {
    expect(tagSlug('futa/trans protagonist')).toBe('futatrans-protagonist');
    expect(tagSlug('point & click')).toBe('point-click');
    expect(tagSlug('gay (avoidable)')).toBe('gay-avoidable');
    expect(tagSlug('sci-fi')).toBe('sci-fi');
  });

  test('convertit en identifiants F95Checker, sans doublon, alias compris', () => {
    expect(
      convertLcTags([
        '3dcg',
        'big-tits',
        'futatrans-protagonist',
        'male-domination',
        'netorare',
        'ntr', // même identifiant que netorare
      ]),
    ).toEqual({ ids: [4, 37, 58, 76, 90], unknown: [] });
  });

  test('ignore les tags sans équivalent, garde les inconnus à part', () => {
    expect(
      convertLcTags(['small-tits', 'action', 'wholesome', '3dcg']),
    ).toEqual({
      ids: [4],
      unknown: ['wholesome'],
    });
  });

  test('lcGameToThread remplit tags et unknownTags', () => {
    const thread = lcGameToThread({
      ...game,
      tags: ['3dcg', 'animated', 'mystery'],
    });
    expect(thread.tags).toEqual([4, 8]);
    expect(thread.unknownTags).toEqual(['mystery']);
  });
});

describe('createLcClient', () => {
  const setup = (responses: (() => Response)[]) => {
    const requests: { url: string; headers: Headers }[] = [];
    const sleeps: number[] = [];
    let clock = 0;
    const client = createLcClient({
      baseUrl: 'https://lc.test/lu-api',
      apiKey: KEY,
      userAgent: 'test-agent',
      minIntervalMs: 2500,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      fetch: (async (url: string, init: RequestInit) => {
        requests.push({ url, headers: new Headers(init.headers) });
        const next = responses.shift();
        if (!next) throw new Error('requête inattendue');
        return next();
      }) as unknown as typeof fetch,
    });
    return { client, requests, sleeps };
  };

  test('envoie la clé et le User-Agent, et espace les requêtes', async () => {
    const { client, requests, sleeps } = setup([
      () => jsonResponse(fixture('lc-game')),
      () => jsonResponse({ items: [], next: 5 }),
    ]);

    expect((await client.game(14806)).title).toBe('Example Game');
    await client.releases(5);

    expect(requests.map((r) => r.url)).toEqual([
      'https://lc.test/lu-api/v1/game?id=14806',
      `https://lc.test/lu-api/v1/releases?since=5&limit=${LC_RELEASES_LIMIT}`,
    ]);
    expect(requests[0]?.headers.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(requests[0]?.headers.get('user-agent')).toBe('test-agent');
    expect(sleeps).toEqual([2500]);
  });

  test('404 (page HTML) → not_found, 401 → unauthorized', async () => {
    const { client } = setup([
      () => new Response('<!doctype html>', { status: 404 }),
      () => jsonResponse({ error: 'A valid personal API key…' }, 401),
    ]);

    await expect(client.game(1)).rejects.toMatchObject({ kind: 'not_found' });
    await expect(client.game(1)).rejects.toMatchObject({
      kind: 'unauthorized',
    });
  });

  test('429 : attend Retry-After puis réessaie une fois', async () => {
    const { client, sleeps } = setup([
      () =>
        new Response('{}', { status: 429, headers: { 'retry-after': '7' } }),
      () => jsonResponse(fixture('lc-game')),
    ]);

    expect((await client.game(14806)).id).toBe(14806);
    expect(sleeps).toContain(7000);
  });

  test('429 avec un délai trop long → rate_limited, sans attendre', async () => {
    const { client, sleeps } = setup([
      () =>
        new Response('{}', { status: 429, headers: { 'retry-after': '1800' } }),
    ]);

    await expect(client.game(1)).rejects.toMatchObject({
      kind: 'rate_limited',
    });
    expect(sleeps).toEqual([]);
  });

  test('une réponse au mauvais format → invalid_response', async () => {
    const { client } = setup([() => jsonResponse({ id: 'x' })]);
    await expect(client.game(1)).rejects.toMatchObject({
      kind: 'invalid_response',
    });
  });
});

describe('runLcSync', () => {
  const NOW = 1_800_000_000_000;
  const nowSec = NOW / 1000;

  const recorder = () => {
    const calls = {
      updated: [] as { id: number; lastChange: number | null }[],
      unchanged: [] as number[][],
      notFound: [] as number[],
      failed: [] as { id: number; kind: string }[],
    };
    const sink: SyncSink = {
      onUpdate: ({ id, lastChange }) => {
        calls.updated.push({ id, lastChange });
      },
      onUnchanged: (ids) => {
        calls.unchanged.push(ids);
      },
      onNotFound: ({ id }) => {
        calls.notFound.push(id);
      },
      onFailure: ({ id, kind }) => {
        calls.failed.push({ id, kind });
      },
    };
    return { calls, sink };
  };

  const release = (thread_id: number, on_lc_at: number) => ({
    thread_id,
    version: '1',
    on_lc_at,
  });

  test('ne récupère que les jeux avec une nouvelle version, et les jamais synchronisés', async () => {
    const since: number[] = [];
    const fetched: number[] = [];
    const client: LcClient = {
      releases: async (s) => {
        since.push(s);
        return {
          items: [
            release(1, nowSec - 100), // déjà connu : pas plus récent
            release(2, nowSec - 50), // nouvelle version
            release(99, nowSec - 40), // pas suivi
          ],
          next: nowSec - 40,
        };
      },
      game: async (id) => {
        fetched.push(id);
        return { ...game, id, on_lc_at: id === 2 ? nowSec - 50 : 0 };
      },
    };
    const { calls, sink } = recorder();

    const report = await runLcSync(
      [
        { id: 1, lastChange: nowSec - 100 },
        { id: 2, lastChange: nowSec - 200 },
        { id: 3, lastChange: null },
      ],
      { client, sink, now: () => NOW },
    );

    expect(since).toEqual([nowSec - 200]);
    expect(fetched.sort()).toEqual([2, 3]);
    expect(calls.unchanged).toEqual([[1]]);
    expect(calls.updated).toEqual(
      expect.arrayContaining([
        { id: 2, lastChange: nowSec - 50 },
        { id: 3, lastChange: null },
      ]),
    );
    expect(report).toMatchObject({
      total: 3,
      checked: 3,
      changed: 2,
      fullDone: 2,
      updated: 2,
      unchanged: 1,
      failed: 0,
    });
  });

  test('borne `since` à 7 jours et suit les pages pleines', async () => {
    const since: number[] = [];
    const client: LcClient = {
      releases: async (s) => {
        since.push(s);
        const full = since.length === 1;
        return {
          items: Array.from({ length: full ? LC_RELEASES_LIMIT : 1 }, (_, i) =>
            release(1000 + i, s + 1),
          ),
          next: s + 1,
        };
      },
      game: async () => game,
    };

    await runLcSync([{ id: 1, lastChange: 1 }], {
      client,
      sink: recorder().sink,
      now: () => NOW,
    });

    const floor = nowSec - LC_LOOKBACK_SECONDS;
    expect(since).toEqual([floor, floor + 1]);
  });

  test('sans liste des versions, tous les jeux connus échouent ; les nouveaux sont quand même récupérés', async () => {
    const client: LcClient = {
      releases: async () => {
        throw new IndexerError('rate_limited', 'quota');
      },
      game: async () => {
        throw new IndexerError('not_found', 'HTTP 404');
      },
    };
    const { calls, sink } = recorder();

    const report = await runLcSync(
      [
        { id: 1, lastChange: 5 },
        { id: 2, lastChange: null },
      ],
      { client, sink, now: () => NOW },
    );

    expect(calls.failed).toEqual([{ id: 1, kind: 'rate_limited' }]);
    expect(calls.notFound).toEqual([2]);
    expect(calls.unchanged).toEqual([]);
    expect(report).toMatchObject({ failed: 1, notFound: 1, checked: 2 });
  });

  test('sans jeu déjà synchronisé, v1/releases n’est pas appelé', async () => {
    let polled = false;
    const client: LcClient = {
      releases: async () => {
        polled = true;
        return { items: [], next: 0 };
      },
      game: async () => game,
    };

    await runLcSync([{ id: 1, lastChange: null }], {
      client,
      sink: recorder().sink,
    });
    expect(polled).toBe(false);
  });
});

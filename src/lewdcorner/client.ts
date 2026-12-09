import * as v from 'valibot';
import { IndexerError, type RequestInfo } from '../indexer/client.ts';
import {
  type LcGame,
  type LcReleases,
  lcGameSchema,
  lcReleasesSchema,
} from './schemas.ts';

/** Maximum accepté par `v1/releases`. */
export const LC_RELEASES_LIMIT = 200;
const THREAD_ID_MAX = 99_999_999;

export interface LcClient {
  /** Une page des versions arrivées sur LewdCorner après `since`. */
  releases(since: number, signal?: AbortSignal): Promise<LcReleases>;
  /** Fiche d'un jeu. `not_found` si le thread n'existe pas ou n'est pas visible par la clé. */
  game(id: number, signal?: AbortSignal): Promise<LcGame>;
}

export interface LcClientOptions {
  baseUrl: string;
  apiKey: string;
  userAgent: string;
  /**
   * Écart minimal entre deux requêtes, toutes origines confondues (cycle, actualisation, aperçu).
   * Le quota est par minute et par heure, partagé par toutes les clés du compte.
   */
  minIntervalMs: number;
  /** Au-delà, un `429` n'est pas attendu : l'appel échoue et sera retenté au prochain cycle. */
  maxRetryAfterMs?: number;
  timeoutMs?: number;
  onRequest?: (info: RequestInfo) => void;
  fetch?: typeof globalThis.fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

const abortableSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

export const createLcClient = ({
  baseUrl,
  apiKey,
  userAgent,
  minIntervalMs,
  maxRetryAfterMs = 120_000,
  timeoutMs = 30_000,
  onRequest,
  fetch = globalThis.fetch,
  sleep = abortableSleep,
  now = Date.now,
}: LcClientOptions): LcClient => {
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;

  //? File unique : les requêtes partent une à une, espacées d'au moins `minIntervalMs`.
  let tail: Promise<unknown> = Promise.resolve();
  let lastStart = Number.NEGATIVE_INFINITY;
  const throttled = <T>(
    task: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> => {
    const run = tail.then(async () => {
      const wait = lastStart + minIntervalMs - now();
      if (wait > 0) await sleep(wait, signal);
      lastStart = now();
      return task();
    });
    tail = run.catch(() => {});
    return run;
  };

  const send = async (path: string, signal?: AbortSignal) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const startedAt = performance.now();
    const elapsed = () => Math.round(performance.now() - startedAt);
    try {
      const response = await fetch(`${base}${path}`, {
        headers: {
          authorization: `Bearer ${apiKey}`,
          'user-agent': userAgent,
          accept: 'application/json',
        },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      onRequest?.({
        path,
        status: response.status,
        durationMs: elapsed(),
        cache: null,
      });
      return response;
    } catch (cause) {
      onRequest?.({
        path,
        status: null,
        durationMs: elapsed(),
        cache: null,
        error: String(cause),
      });
      throw new IndexerError('network', `GET ${path} : ${String(cause)}`, {
        cause,
      });
    }
  };

  const get = async <TSchema extends v.GenericSchema>(
    path: string,
    schema: TSchema,
    signal?: AbortSignal,
  ): Promise<v.InferOutput<TSchema>> => {
    let response = await throttled(() => send(path, signal), signal);

    //? Un seul nouvel essai, après le délai demandé s'il reste raisonnable.
    if (response.status === 429) {
      const retryAfterMs =
        Number(response.headers.get('retry-after') ?? 60) * 1000;
      if (!(retryAfterMs <= maxRetryAfterMs)) {
        throw new IndexerError(
          'rate_limited',
          `GET ${path} : quota atteint, réessayer dans ${retryAfterMs / 1000} s`,
          { status: 429 },
        );
      }
      await sleep(retryAfterMs, signal);
      response = await throttled(() => send(path, signal), signal);
    }

    const { status } = response;
    //? Le `404` est une page HTML, pas un corps JSON : le statut suffit.
    if (status === 404) {
      throw new IndexerError('not_found', `GET ${path} : HTTP 404`, { status });
    }
    if (status === 401 || status === 403) {
      const body = (await response.json().catch(() => null)) as {
        error?: unknown;
      } | null;
      throw new IndexerError(
        'unauthorized',
        `GET ${path} : HTTP ${status}${typeof body?.error === 'string' ? ` (${body.error})` : ''}`,
        { status },
      );
    }
    if (status === 429) {
      throw new IndexerError('rate_limited', `GET ${path} : HTTP 429`, {
        status,
      });
    }
    if (status !== 200) {
      throw new IndexerError('http', `GET ${path} : HTTP ${status}`, {
        status,
      });
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch (cause) {
      throw new IndexerError(
        'invalid_response',
        `GET ${path} : corps non JSON`,
        { status, cause },
      );
    }
    const result = v.safeParse(schema, body);
    if (!result.success) {
      throw new IndexerError(
        'invalid_response',
        `GET ${path} : ${v.summarize(result.issues)}`,
      );
    }
    return result.output;
  };

  return {
    releases(since, signal) {
      if (!Number.isInteger(since) || since < 0) {
        throw new IndexerError('bad_request', `since invalide : ${since}`);
      }
      return get(
        `v1/releases?since=${since}&limit=${LC_RELEASES_LIMIT}`,
        lcReleasesSchema,
        signal,
      );
    },

    game(id, signal) {
      if (!Number.isInteger(id) || id < 1 || id > THREAD_ID_MAX) {
        throw new IndexerError('bad_request', `Id de thread invalide : ${id}`);
      }
      return get(`v1/game?id=${id}`, lcGameSchema, signal);
    },
  };
};

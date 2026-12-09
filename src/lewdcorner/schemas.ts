import * as v from 'valibot';
import type { Thread } from '../indexer/schemas.ts';
import { convertLcTags } from './tags.ts';

//? API Latest Updates v1 de LewdCorner (https://lewdcorner.com/docs/api/). Contrairement à celle de
//? F95Checker, les valeurs sont typées. Seuls les champs utiles sont validés ; les autres sont ignorés.
//? Les dates sont en secondes Unix (UTC), `0` signifie « inconnue ».

const timestamp = v.pipe(v.number(), v.integer(), v.minValue(0));
const threadId = v.pipe(v.number(), v.integer(), v.minValue(1));

/** `GET v1/game?id=` (les `releases` de la réponse ne sont pas lues). */
export const lcGameSchema = v.object({
  id: threadId,
  title: v.string(),
  developer: v.string(),
  version: v.string(),
  //? Version arrivée sur LewdCorner : c'est elle qui sert de `last_change`.
  on_lc_at: timestamp,
  released_at: timestamp,
  abandoned: v.boolean(),
  //? Libellés affichés : moteur (« Ren'Py »), rendu (« DAZ ») et statut (« Completed »…).
  prefixes: v.array(v.string()),
  //? Slugs (`big-tits`, `3d-game`), convertis en identifiants F95Checker par `lcGameToThread`.
  tags: v.array(v.string()),
  cover: v.string(),
  previews: v.array(v.string()),
  overview: v.string(),
  rating: v.number(),
  rating_count: v.pipe(v.number(), v.integer(), v.minValue(0)),
});

export type LcGame = v.InferOutput<typeof lcGameSchema>;

const lcReleaseSchema = v.object({
  thread_id: threadId,
  version: v.string(),
  on_lc_at: timestamp,
});

/** `GET v1/releases?since=` : arrivées sur LewdCorner après `since`, de la plus ancienne à la plus récente. */
export const lcReleasesSchema = v.object({
  items: v.array(lcReleaseSchema),
  //? À renvoyer comme `since` à l'appel suivant.
  next: timestamp,
});

export type LcReleases = v.InferOutput<typeof lcReleasesSchema>;

//? Préfixes de statut relevés le 09/12/2026 via les filtres `prefix_status_inc` de `v1/games`.
//? Un jeu sans aucun de ces préfixes est en cours. Les valeurs sont les identifiants de statut de
//? F95Checker (voir `mapping.ts`), pour que les deux origines partagent le même chemin d'écriture.
const STATUS_PREFIXES: Readonly<Record<string, number>> = {
  Completed: 2,
  'On Hold': 3,
  Abandoned: 4,
};
const IN_PROGRESS = 1;
const ABANDONED = 4;

const statusOf = (game: LcGame) => {
  for (const prefix of game.prefixes) {
    const status = STATUS_PREFIXES[prefix];
    if (status !== undefined) return status;
  }
  return game.abandoned ? ABANDONED : IN_PROGRESS;
};

/**
 * Convertit un jeu LewdCorner au format `Thread` de F95Checker, pour réutiliser telle quelle
 * l'écriture en base. Ce que LewdCorner ne fournit pas (liens, avis) est laissé vide : l'écriture
 * conserve alors la valeur en base. Les tags sont convertis en identifiants F95Checker ; les slugs
 * sans correspondance vont dans `unknownTags`.
 */
export const lcGameToThread = (game: LcGame): Thread => {
  const tags = convertLcTags(game.tags);
  return {
    name: game.title,
    version: game.version === '' ? null : game.version,
    developer: game.developer === '' ? null : game.developer,
    //? Pas d'équivalent : le type n'est ni lu ni écrit par le scraper.
    type: 0,
    status: statusOf(game),
    tags: tags.ids,
    unknownTags: tags.unknown,
    //? Comme sur F95 (date du thread, remplacée à chaque changement de version) : la date d'arrivée
    //? de la version sur LewdCorner, à défaut sa date de sortie.
    lastUpdated: game.on_lc_at > 0 ? game.on_lc_at : game.released_at,
    score: game.rating,
    votes: game.rating_count,
    downloads: [],
    //? Vide tant que LewdCorner n'a pas fini de générer la miniature : la valeur en base est conservée.
    imageUrl: game.cover === '' ? null : game.cover,
    previewsUrls: game.previews,
    reviewsTotal: 0,
    reviews: [],
    description: game.overview,
    changelog: '',
    cachedAt: game.on_lc_at,
  };
};

import { concurrencyLimit } from './concurrency-limit.js';

const loadSuggestion = concurrencyLimit(3);
const episodeKey = (season, episode) => `${season}:${episode}`;

export async function nextContinueWatchingEpisodes({ progress, continueWatching }, { episodes, seasons, today = new Date().toISOString().slice(0, 10) }) {
  const resuming = new Set(continueWatching.filter(item => item.type === 'tv').map(item => item.id));
  const shows = new Map();
  for (const { media, watched, updatedAt } of progress) {
    if (!watched || media.type !== 'tv' || !media.season || !media.episode || resuming.has(media.id)) continue;
    const show = shows.get(media.id);
    if (!show) {
      shows.set(media.id, { last: media, updatedAt, watched: new Set([episodeKey(media.season, media.episode)]) });
      continue;
    }
    show.watched.add(episodeKey(media.season, media.episode));
    // Bulk marking gives episodes the same timestamp; continue after the last one.
    if (updatedAt === show.updatedAt && (media.season > show.last.season || media.season === show.last.season && media.episode > show.last.episode)) show.last = media;
  }
  const suggestions = await Promise.all([...shows.values()].slice(0, 12).map(({ last, watched }) => loadSuggestion(async () => {
    try {
      const find = async (season, after) => (await episodes(last.id, season)).find(item => item.number > after && !watched.has(episodeKey(season, item.number)));
      const card = (season, episode) => episode.airDate && episode.airDate > today ? null : {
        ...last, season, episode: episode.number, episodeTitle: episode.name,
        durationHint: episode.runtime ? episode.runtime * 60 : undefined, episodeStill: episode.still, nextEpisode: true
      };
      const next = await find(last.season, last.episode);
      if (next) return card(last.season, next);
      for (const { number } of await seasons(last.id)) {
        if (number <= last.season) continue;
        const first = await find(number, 0);
        if (first) return card(number, first);
      }
      return null;
    } catch {
      // A catalogue error for one show must not remove the rest of the shelf.
      return null;
    }
  })));
  return suggestions.filter(Boolean);
}

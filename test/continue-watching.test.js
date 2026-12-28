import test from 'node:test';
import assert from 'node:assert/strict';
import { nextContinueWatchingEpisodes } from '../src/lib/server/continue-watching.js';

const media = (id, season, episode) => ({ id, type: 'tv', title: `Show ${id}`, poster: `/poster-${id}.jpg`, season, episode });
const watched = (id, season, episode, updatedAt) => ({ media: media(id, season, episode), watched: true, updatedAt });
const episode = (number, options = {}) => ({ number, name: `Episode ${number}`, ...options });
const today = '2026-12-28';

test('a series with a resume stays on that episode; completed series get the next unwatched poster', async () => {
  const items = await nextContinueWatchingEpisodes({
    continueWatching: [media(2, 1, 2)],
    progress: [watched(2, 1, 1, 5), watched(1, 1, 2, 4), watched(1, 1, 3, 4), watched(1, 1, 4, 2)]
  }, {
    today, seasons: async () => assert.fail('No season rollover needed'),
    episodes: async (id, season) => {
      assert.deepEqual([id, season], [1, 1]);
      return [episode(3), episode(4), episode(5, { still: '/still.jpg', runtime: 42 })];
    }
  });
  assert.deepEqual(items, [{ ...media(1, 1, 5), episodeTitle: 'Episode 5', durationHint: 2520, episodeStill: '/still.jpg', nextEpisode: true }]);
});

test('the shelf rolls across seasons without offering unaired, finished, or unavailable series', async () => {
  const items = await nextContinueWatchingEpisodes({
    continueWatching: [], progress: [watched(1, 1, 2, 5), watched(2, 1, 1, 4), watched(3, 2, 3, 3), watched(4, 1, 1, 2)]
  }, {
    today,
    seasons: async id => {
      if (id === 1) return [{ number: 1 }, { number: 3 }];
      assert.equal(id, 3);
      return [{ number: 1 }, { number: 2 }];
    },
    episodes: async (id, season) => {
      if (id === 2) return [episode(2, { airDate: '2026-12-29' }), episode(3)];
      if (id === 4) throw new Error('TMDB unavailable');
      return id === 1 && season === 3 ? [episode(1, { airDate: today })] : [];
    }
  });
  assert.deepEqual(items.map(({ id, season, episode, poster }) => [id, season, episode, poster]), [[1, 3, 1, '/poster-1.jpg']]);
});

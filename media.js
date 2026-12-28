const TMDB_IMAGE_ROOT = 'https://image.tmdb.org/t/p';

export function tmdbImage(path, size = 'w500') {
  return path ? `${TMDB_IMAGE_ROOT}/${size}${path}` : null;
}

export function mapTmdbRuntime(payload) {
  const minutes = Number(payload?.runtime);
  return Number.isFinite(minutes) && minutes > 0 ? Math.round(minutes * 60) : 0;
}

export function mapTmdbTitles(payload, forcedType) {
  return (payload.results || []).flatMap(item => {
    const type = forcedType || item.media_type;
    if (!['movie', 'tv'].includes(type)) return [];
    return [{
      id: item.id,
      type,
      title: item.title || item.name,
      year: String(item.release_date || item.first_air_date || '').slice(0, 4),
      overview: item.overview || '',
      poster: tmdbImage(item.poster_path),
      ...(item.backdrop_path ? { backdrop: tmdbImage(item.backdrop_path, 'w1280') } : {})
    }];
  });
}

export function mapTmdbTitleDetails(payload, forcedType) {
  const type = forcedType || (payload?.title ? 'movie' : 'tv');
  return {
    id: payload?.id,
    type,
    title: payload?.title || payload?.name || '',
    year: String(payload?.release_date || payload?.first_air_date || '').slice(0, 4),
    overview: payload?.overview || '',
    poster: tmdbImage(payload?.poster_path),
    backdrop: tmdbImage(payload?.backdrop_path, 'w1280')
  };
}

export function mapTmdbSeasons(payload) {
  return (payload.seasons || [])
    .filter(item => Number.isInteger(item.season_number) && item.season_number > 0)
    .map(item => ({ id: item.id, number: item.season_number, name: item.name || `Season ${item.season_number}`, episodeCount: item.episode_count || 0 }))
    .sort((a, b) => a.number - b.number);
}

export function mapTmdbEpisodes(payload) {
  return (payload.episodes || [])
    .filter(item => Number.isInteger(item.episode_number) && item.episode_number > 0)
    .map(item => ({
      id: item.id,
      number: item.episode_number,
      name: item.name || `Episode ${item.episode_number}`,
      airDate: item.air_date || '',
      overview: item.overview || '',
      runtime: item.runtime || 0,
      still: tmdbImage(item.still_path, 'w300')
    }))
    .sort((a, b) => a.number - b.number);
}

export function episodeTag(media) {
  if (!media.season || !media.episode) return '';
  return `S${String(media.season).padStart(2, '0')}E${String(media.episode).padStart(2, '0')}`;
}

export function titleVariants(title) {
  const original = String(title || '').trim();
  const normalized = titleTokens(original).join(' ');
  const alternate = normalized === 'harry potter and the philosophers stone'
    ? "Harry Potter and the Sorcerer's Stone"
    : normalized === 'harry potter and the sorcerers stone'
      ? "Harry Potter and the Philosopher's Stone"
      : '';
  return [...new Set([original, alternate].flatMap(value => [
    value,
    value.replace(/['‘’`]/g, '').replace(/\s+/g, ' ').trim()
  ]).filter(Boolean))];
}

function titleTokens(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/['‘’`]/g, '')
    .replace(/&/g, ' and ')
    .match(/[\p{L}\p{N}]+/gu) || [];
}

export function releaseTitleMatches(release, media) {
  const expectedTitles = [media?.title, ...(media?.alternativeTitles || [])].flatMap(titleVariants).map(titleTokens).filter(tokens => tokens.length);
  if (!media?.title && !media?.alternativeTitles?.length) return true;
  const title = String(release?.title || '').replace(/^(?:\s*\[[^\]]*\]\s*)+/, '');
  // Episode names and release groups are not evidence of the requested title.
  const episodic = media?.type === 'tv' || media?.season && media?.episode;
  const actual = titleTokens(episodic
    ? title.split(/\b(?:s\d{1,2}[ ._-]*e\d{1,3}|\d{1,2}x\d{1,3})\b/i)[0]
    : title);
  const year = /^(?:19|20)\d{2}$/.test(String(media?.year)) ? String(media.year) : null;
  return expectedTitles.some(expected => {
    if (!expected.every((token, index) => actual[index] === token)) return false;
    const suffixTokens = actual.slice(expected.length);
    // A year before the episode tag identifies the series; years after it may
    // instead identify the episode's air date.
    if (episodic && year && suffixTokens.some(token => /^(?:19|20)\d{2}$/.test(token) && token !== year)) return false;
    const suffix = suffixTokens.join(' ');
    if (!episodic && year) {
      // Only a year before technical metadata identifies the film.
      const releaseYear = suffix.match(/^(?:(?:remastered|extended|unrated|uncut|directors cut|theatrical|criterion|imax) )*((?:19|20)\d{2})(?: |$)/)?.[1];
      if (releaseYear && releaseYear !== year) return false;
    }
    // A longer title is a different work, not a match for its shorter prefix.
    if (suffix && !/^(?:(?:19|20)\d{2}|(?:480|576|720|1080|2160)[pi]|4k|uhd|blu ?ray|b[dr]rip|web(?: ?dl| ?rip)?|h ?26[45]|x26[45]|hevc|avc|av1|dvd(?:rip)?|remux|remastered|extended|unrated|uncut|directors cut|theatrical|criterion|imax|proper|repack|internal|eng(?:lish)?|multi|dual|mkv|mp4|m4v|avi|mov|m2?ts|webm)(?: |$)/.test(suffix)) return false;
    return !/\b(?:special features|bonus|extras|featurettes?|making of|sample|trailer)\b/.test(suffix);
  });
}

function releaseEpisodeTier(title, media) {
  const episode = title.match(/(?:^|[\W_])(?:s(\d{1,2})[ ._-]*e(\d{1,3})|(\d{1,2})x(\d{1,3}))(?!\d)/i);
  return episode && Number(episode[1] ?? episode[3]) === Number(media.season)
    && Number(episode[2] ?? episode[4]) === Number(media.episode) ? 0 : 1;
}

function releaseMatchScore(release, media) {
  const title = release.title.toLowerCase();
  let score = releaseAudioConfidence(release);
  if (media.type !== 'tv' && media.year && title.includes(media.year)) score += 16;
  return score;
}

export function releaseAudioConfidence(release) {
  const text = ` ${String(release?.title || '').toLowerCase().replace(/[._-]+/g, ' ')} `;
  if (/\b(?:eng|english)\b/.test(text)) return 3;
  if (/\bsubbed\b/.test(text)) return 0;
  if (/\bdual(?: audio)?\b/.test(text)) return 2;
  if (/\b(?:german|deutsch|french|truefrench|vff|vfq|italian|ita|spanish|castilian|latino|rus|russian|ukr|ukrainian|polish|pldub|dutch|nl|danish|swedish|norwegian|finnish|hindi|tamil|telugu|korean|japanese|jpn|chinese|mandarin|cantonese|turkish|arabic)\b/.test(text)) return 0;
  if (/\b(?:multi(?: audio)?|dubbed|dub)\b/.test(text)) return 2;
  return 1;
}

export function englishAudioRelease(release) {
  if (/anime/i.test(String(release?.category || ''))) {
    const text = String(release?.title || '').toLowerCase().replace(/[._-]+/g, ' ');
    return /\b(?:eng|english|dual(?: audio)?)\b/.test(text);
  }
  return releaseAudioConfidence(release) > 0;
}

export function unverifiedAnimeAudioRelease(release) {
  if (!/anime/i.test(String(release?.category || '')) || englishAudioRelease(release)) return false;
  const text = String(release?.title || '').toLowerCase().replace(/[._-]+/g, ' ');
  return releaseAudioConfidence(release) === 1 && !/\bsub(?:bed|s)?\b/.test(text);
}

export function releaseResolution(release) {
  const title = String(release.title || '').toLowerCase();
  // A 1080p encode can be sourced from a UHD disc; the explicit output
  // resolution takes precedence over source-provenance labels.
  if (/\b2160p\b/.test(title)) return 2160;
  if (/\b1080p\b/.test(title)) return 1080;
  if (/\b720p\b/.test(title)) return 720;
  if (/\b(?:4k|uhd)\b/.test(title)) return 2160;
  return 0;
}

const QUALITY_CODECS = ['Unknown', 'H.264', 'HEVC', 'AV1'];
const QUALITY_SOURCES = ['REMUX', 'Blu-ray', 'WEB-DL', 'WEBRip', 'HDTV', 'DVD', 'Unknown', 'CAM'];
const QUALITY_BITRATE_TIERS = ['preferred', 'unknown', 'high', 'low'];
// Broad TOTAL bitrate heuristics, not measured video quality. Efficient codecs
// need less bitrate; audio, grain and disc remuxes can legitimately need more.
const QUALITY_BITRATE_BANDS = {
  2160: { minimum: [15, 15, 8, 6], maximum: 100, remuxMaximum: 160 },
  1080: { minimum: [5, 5, 3, 2.5], maximum: 40, remuxMaximum: 80 },
  720: { minimum: [2.5, 2.5, 1.5, 1.2], maximum: 20, remuxMaximum: 40 }
};

function qualityCodec(title) {
  if (/(?:^|[\W_])av1(?:$|[\W_])/i.test(title)) return 3;
  if (/(?:^|[\W_])(?:hevc|[hx][ ._-]?265)(?:$|[\W_])/i.test(title)) return 2;
  if (/(?:^|[\W_])(?:avc|[hx][ ._-]?264)(?:$|[\W_])/i.test(title)) return 1;
  return 0;
}

function qualitySource(release) {
  const title = String(release?.title || '');
  // Bad acquisition tags override better-looking provenance elsewhere in a name.
  if (/(?:^|[\W_])(?:hdcam|cam|hdts|telesync|telecine|ts|tc)(?:$|[\W_])/i.test(title)) return 7;
  if (/(?:^|[\W_])remux(?:$|[\W_])/i.test(title)) return 0;
  if (/(?:^|[\W_])(?:blu[ ._-]?ray|b[dr]rip)(?:$|[\W_])/i.test(title)) return 1;
  if (/(?:^|[\W_])web[ ._-]?dl(?:$|[\W_])/i.test(title)) return 2;
  if (/(?:^|[\W_])web[ ._-]?rip(?:$|[\W_])/i.test(title)) return 3;
  if (/(?:^|[\W_])hdtv(?:$|[\W_])/i.test(title)) return 4;
  if (/(?:^|[\W_])dvd(?:rip)?(?:$|[\W_])/i.test(title)) return 5;
  return 6;
}

function qualityDuration(media) {
  const duration = Number(media?.durationHint);
  return Number.isFinite(duration) && duration > 0 ? duration : media?.type === 'tv' ? 2700 : 7200;
}

function qualityBitrate(release, media) {
  const size = Number(release?.size);
  return Number.isFinite(size) && size > 0 ? size / qualityDuration(media) * 8 / 1e6 : null;
}

function qualityBitrateTier(release, media) {
  const bitrate = qualityBitrate(release, media);
  const band = QUALITY_BITRATE_BANDS[releaseResolution(release)];
  if (bitrate === null || !band) return 1;
  if (bitrate < band.minimum[qualityCodec(release.title)]) return 3;
  if (bitrate > (qualitySource(release) === 0 ? band.remuxMaximum : band.maximum)) return 2;
  return 0;
}

export function releaseQuality(release, media) {
  const resolution = releaseResolution(release);
  const codec = QUALITY_CODECS[qualityCodec(release?.title)];
  const source = QUALITY_SOURCES[qualitySource(release)];
  const bitrateMbps = qualityBitrate(release, media);
  const bitrateTier = QUALITY_BITRATE_TIERS[qualityBitrateTier(release, media)];
  const duration = Number(media?.durationHint);
  const runtimeEstimated = !Number.isFinite(duration) || duration <= 0;
  const bitrate = bitrateMbps === null ? 'Total bitrate unknown'
    : `~${bitrateMbps.toFixed(1)} Mbps total (estimate from size${runtimeEstimated ? '; runtime estimate' : ' and runtime'})`;
  const warning = bitrateTier === 'low' ? ' · Low estimated bitrate for this resolution/codec; may be heavily compressed'
    : bitrateTier === 'high' ? ' · Above the preferred estimated bitrate band' : '';
  return {
    codec, source, bitrateMbps, bitrateEstimated: bitrateMbps !== null, bitrateTier,
    summary: `${resolution ? `${resolution}p` : 'Resolution unknown'} · ${source === 'Unknown' ? 'Source unknown' : source} · ${codec === 'Unknown' ? 'Codec unknown' : codec} · ${bitrate}${warning}`
  };
}

export function comparableStandalone(archive, standalone, media) {
  const resolution = releaseResolution(archive);
  return resolution > 0 && resolution === releaseResolution(standalone)
    && qualitySource(standalone) !== 7 && qualityBitrateTier(standalone, media) <= 1;
}

function releaseArchiveKind(title) {
  // Split ZIP is not a supported progressive layout. A single ZIP or 7z,
  // split 7z, and RAR can still stream if their actual layout permits it.
  if (/\.(?:zip\.\d{3,}|z\d\d)\b/i.test(title)) return 'download';
  if (/\.(?:rar|r\d\d|7z|zip)\b/i.test(title)) return 'archive';
  return null;
}

export function releaseUpscaled(title) {
  return /(?:^|[\W_])up[ ._-]?scal(?:e|ed|ing)(?:$|[\W_])/i.test(title);
}

export function releasePlaybackTier(release, knownArchive) {
  const { title } = release;
  const archive = knownArchive || releaseArchiveKind(title);
  if (archive) return archive === 'download' ? 3 : 2;
  // Most indexers omit the container. An H.264 tag is enough to predict
  // remuxing, but the file and opening checks still decide at playback time.
  const subject = /\.(?:mkv|mp4|m4v|mov|webm)(?:"|\s|$)/i.test(title) ? title : 'candidate.mkv';
  return playbackStrategy(subject, title) === 'remux' ? 0 : 1;
}

export function likelyDirectRelease(release, media, knownArchive) {
  return (!media.season || !media.episode || releaseEpisodeTier(release.title, media) === 0)
    && englishAudioRelease(release) && !releaseUpscaled(release.title) && qualitySource(release) !== 7
    && qualityBitrateTier(release, media) <= 1 && releasePlaybackTier(release, knownArchive) === 0;
}

function releasePreference(release, media, { manualReleaseSelection = false, allowUnverifiedAnimeAudio = false, knownArchive }) {
  const episode = media.season && media.episode ? releaseEpisodeTier(release.title, media) : 0;
  const source = qualitySource(release);
  const bitrate = qualityBitrateTier(release, media);
  const resolution = -releaseResolution(release);
  const match = -releaseMatchScore(release, media);
  const audio = allowUnverifiedAnimeAudio && !englishAudioRelease(release) ? 1 : 0;
  if (manualReleaseSelection) return [episode, audio, Number(source === 7), resolution, source, bitrate, match];
  const playback = releasePlaybackTier(release, knownArchive?.(release));
  // Put estimated bandwidth risks behind ordinary candidates, then prefer
  // video copy. Within that path, favour a known good encode over an unknown
  // or heavily compressed one before using resolution as a quality signal.
  return [
    episode, audio, Number(source === 7), Number(playback === 3),
    Number(bitrate === 2), Number(releaseUpscaled(release.title)), playback,
    bitrate === 3 ? 2 : Number(bitrate === 1), resolution, source, match
  ];
}

// Provider hints may break ties, but must not change the playback or quality policy.
export function releasePreferenceKey(release, media, preferences = {}) {
  return releasePreference(release, media, preferences).join(':');
}

export function rankReleases(releases, media, preferences = {}) {
  return releases
    .filter(release => releaseTitleMatches(release, media)
      && (englishAudioRelease(release) || preferences.allowUnverifiedAnimeAudio && unverifiedAnimeAudioRelease(release))
      && releaseDynamicRange(release) === 'sdr')
    .map(release => ({ release, order: releasePreference(release, media, preferences) }))
    .sort((a, b) => {
      for (let index = 0; index < a.order.length; index++) {
        if (a.order[index] !== b.order[index]) return a.order[index] - b.order[index];
      }
      return 0;
    })
    .map(({ release }) => release);
}

export function releaseReadiness(release) {
  const archive = releaseArchiveKind(release.title);
  if (archive === 'download') return { kind: 'download', label: 'Download first' };
  if (archive) return { kind: 'check', label: 'Archive — checking on start' };
  if (releasePlaybackTier(release) === 0) return { kind: 'direct', label: 'Likely no video re-encode' };
  if (releaseDynamicRange(release) !== 'sdr' || qualityCodec(release.title) >= 2 || /\.webm\b/i.test(release.title)) return { kind: 'convert', label: 'Live conversion' };
  return { kind: 'check', label: 'Checking on start' };
}

export function releaseDynamicRange(release) {
  const text = ` ${String(typeof release === 'string' ? release : release?.title || '').toLowerCase().replace(/[._-]+/g, ' ')} `;
  if (/\b(?:dv|dovi|dolby vision)\b/.test(text)) return 'dolby-vision';
  if (/\b(?:hdr(?:10(?:\+|plus)?)?|hlg)\b/.test(text)) return 'hdr';
  return 'sdr';
}

export function playbackStrategy(subject, releaseTitle = '') {
  const extension = (subject.match(/\.(mkv|mp4|m4v|mov|webm)(?:\"|\s|$)/i) || [])[1]?.toLowerCase();
  const description = `${subject} ${releaseTitle}`;
  if (releaseDynamicRange(description) !== 'sdr' || extension === 'webm') return 'transcode';
  const codec = qualityCodec(description);
  if ((extension === 'mp4' || extension === 'm4v' || extension === 'mov') && codec < 2) return 'remux';
  if (extension === 'mkv' && codec === 1) return 'remux';
  return 'transcode';
}

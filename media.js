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

export function releaseScore(release, media, preferences = {}) {
  const text = release.title.toLowerCase();
  const resolution = releaseResolution(release);
  let score = releaseAudioConfidence(release) * (preferences.playbackQuality === 'quality' ? 5 : 20);
  const tag = episodeTag(media).toLowerCase();
  if (tag && text.includes(tag)) score += 120;
  else if (tag && text.includes(`${media.season}x${String(media.episode).padStart(2, '0')}`)) score += 100;
  if (media.type !== 'tv' && media.year && text.includes(media.year)) score += 80;
  if (resolution === 2160) score += preferences.playbackQuality === 'quality' ? 65 : 30;
  else if (resolution === 1080) score += 40;
  else if (resolution === 720) score += 25;
  if (/web[- .]?dl|bluray|blu[- .]?ray/.test(text)) score += 12;
  const dynamicRange = releaseDynamicRange(release);
  if (dynamicRange === 'dolby-vision') score -= 50;
  else if (dynamicRange === 'hdr') score -= 5;
  if (preferences.playbackQuality !== 'quality') {
    if (/h[ .]?264|x264|avc/.test(text)) score += 15;
    if (/x265|hevc|h[ .]?265/.test(text)) score -= 45;
    if (/av1/.test(text)) score -= 30;
  }
  if (preferences.playbackQuality === 'fast') {
    if (/\.mp4\b|web[- .]?dl.*h[ .]?264|x264/.test(text)) score += 60;
    if (/rar|7z|zip/.test(text)) score -= 80;
    if (resolution === 2160) score -= 35;
  }
  if (/cam|telesync|ts\b/.test(text)) score -= 100;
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

function qualityCodec(release) {
  const title = String(release?.title || '');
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
  if (bitrate < band.minimum[qualityCodec(release)]) return 3;
  if (bitrate > (qualitySource(release) === 0 ? band.remuxMaximum : band.maximum)) return 2;
  return 0;
}

export function releaseQuality(release, media) {
  const resolution = releaseResolution(release);
  const codec = QUALITY_CODECS[qualityCodec(release)];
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

// Soft tiers keep every release available. Best uses bitrate bands; the other
// presets retain their existing GiB/hour limits.
export function releaseSizeTier(release, media, preferences = {}) {
  if (preferences.manualReleaseSelection) return 0;
  if (preferences.playbackQuality === 'quality') return qualityBitrateTier(release, media);
  const size = Number(release.size);
  if (!Number.isFinite(size) || size <= 0) return 1;
  const duration = Number(media.durationHint);
  const hours = Number.isFinite(duration) && duration > 0
    ? duration / 3600 : media.type === 'tv' ? 0.75 : 2;
  const gibPerHour = { fast: 2, balanced: 4 }[preferences.playbackQuality] || 4;
  return size <= gibPerHour * hours * 1024 ** 3 ? 0 : 2;
}

export function rankReleases(releases, media, preferences) {
  const target = { '2160p': 2160, '1080p': 1080, '720p': 720 }[preferences?.targetResolution] || 0;
  const best = preferences?.playbackQuality === 'quality';
  return releases
    .filter(release => releaseTitleMatches(release, media))
    .filter(release => englishAudioRelease(release) || preferences?.allowUnverifiedAnimeAudio && unverifiedAnimeAudioRelease(release))
    .filter(release => releaseDynamicRange(release) === 'sdr')
    .filter(release => !target || releaseResolution(release) <= target)
    .sort((a, b) => (preferences?.allowUnverifiedAnimeAudio ? Number(englishAudioRelease(b)) - Number(englishAudioRelease(a)) : 0)
      || (best
        ? releaseResolution(b) - releaseResolution(a)
          || qualitySource(a) - qualitySource(b)
          || qualityBitrateTier(a, media) - qualityBitrateTier(b, media)
        : releaseSizeTier(a, media, preferences) - releaseSizeTier(b, media, preferences)
          || (target ? releaseResolution(b) - releaseResolution(a) : 0))
      || releaseScore(b, media, preferences) - releaseScore(a, media, preferences));
}

export function releaseReadiness(release) {
  const title = release.title.toLowerCase();
  if (/\.part\d+\.rar|\.rar\b|\.r\d\d\b|\.7z|\.zip\b/.test(title)) return { kind: 'download', label: 'Download first' };
  if (/\.mp4\b|\.m4v\b|\.mov\b|\.webm\b/.test(title) && !/hevc|x265|h[ .]?265|av1/.test(title) && releaseDynamicRange(release) === 'sdr') return { kind: 'direct', label: 'Likely direct' };
  if (releaseDynamicRange(release) !== 'sdr' || /\.mkv\b|hevc|x265|h[ .]?265|av1/.test(title)) return { kind: 'convert', label: 'Live conversion' };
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
  const description = `${subject} ${releaseTitle}`.toLowerCase();
  if (releaseDynamicRange(description) !== 'sdr') return 'transcode';
  if (extension === 'webm') return 'transcode';
  if (['mp4', 'm4v', 'mov'].includes(extension) && !/hevc|h[ .]?265|x265|av1/.test(description)) return 'remux';
  if (extension === 'mkv' && /h[ .]?264|x264|avc/.test(description)) return 'remux';
  return 'transcode';
}

<script>
  let { item, href, inLibrary = false, onLibraryChange, onWatched, onClearProgress, downloaded = false, disabled = false } = $props();
  const episodeCard = $derived(!item.nextEpisode && item.episodeTitle);
  const detail = $derived(item.nextEpisode
    ? item.episodeTitle || `S${item.season} E${item.episode}`
    : episodeCard ? `${item.title} · S${item.season} E${item.episode}` : item.year || (item.type === 'tv' ? 'Series' : 'Film'));
  const label = $derived(item.nextEpisode
    ? `next episode of ${item.title}, season ${item.season}, episode ${item.episode}${item.episodeTitle ? `: ${item.episodeTitle}` : ''}`
    : item.episodeTitle ? `${item.title}, season ${item.season}, episode ${item.episode}: ${item.episodeTitle}` : `${item.title}${item.year ? `, ${item.year}` : ''}`);
  const playHref = $derived(`${href}${href.includes('?') ? '&' : '?'}play=1${item.position ? '&resume=1' : ''}`);
  const artwork = $derived(item.nextEpisode ? item.poster : item.episodeStill || item.poster);
  function recoverArtwork(event) {
    const image = event.currentTarget;
    if (item.poster && image.getAttribute('src') !== item.poster) image.src = item.poster;
    else image.hidden = true;
  }
</script>

<article class="media-card group relative min-w-0 snap-start" class:opacity-35={disabled} class:grayscale={disabled} title={disabled ? `${label} is not downloaded` : label}>
  <div class="relative">
    <a class="media-card-link block focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary" href={disabled ? undefined : href} aria-label={disabled ? `${label} is unavailable offline` : `View details for ${label}`} aria-disabled={disabled} onclick={(event) => { if (disabled) event.preventDefault(); }}>
    <figure class="media-card-poster relative aspect-[2/3] overflow-hidden bg-base-300">
      <span class="grid h-full place-items-center px-3 text-center text-[10px] tracking-[0.18em] text-base-content/35">{item.title}</span>
      {#key artwork}
        {#if artwork}<img class="absolute inset-0 h-full w-full object-cover transition duration-500 group-hover:scale-[1.025]" src={artwork} alt="" loading="lazy" onerror={recoverArtwork} />{/if}
      {/key}
      <span class="absolute inset-0 bg-gradient-to-t from-black/45 via-transparent to-black/5 opacity-0 transition duration-500 group-hover:opacity-100 group-focus-within:opacity-100"></span>
      {#if item.progressPercent > 0}<span class="absolute inset-x-0 bottom-0 h-1 bg-black/70" role="progressbar" aria-label={item.progressPercent < 1 ? 'Less than 1% watched' : `${Math.round(item.progressPercent)}% watched`} aria-valuemin="0" aria-valuemax="100" aria-valuenow={Number(item.progressPercent.toFixed(1))}><span class="block h-full bg-primary" style={`width: max(2px, ${item.progressPercent}%)`}></span></span>{/if}
      {#if downloaded}<span class="absolute bottom-2 left-2 border border-white/25 bg-black/75 px-2 py-1 text-[9px] font-semibold tracking-[0.15em] text-white {item.nextEpisode ? 'group-hover:invisible' : ''}">OFFLINE</span>{/if}
      {#if item.nextEpisode && !disabled}<span aria-hidden="true" class="pointer-events-none invisible absolute bottom-2 left-2 border border-white/25 bg-black/80 px-2 py-1 text-xs font-semibold text-white group-hover:visible">Next episode</span>{/if}
      {#if disabled}<span class="absolute inset-x-2 bottom-2 bg-black/80 px-2 py-1.5 text-center text-[10px] font-semibold tracking-wide text-white">NOT DOWNLOADED</span>{/if}
    </figure>
    </a>
    <a class="media-card-play absolute left-1/2 top-1/2 z-10 grid size-11 -translate-x-1/2 -translate-y-1/2 scale-90 place-items-center border border-white/45 bg-black/55 text-white opacity-0 backdrop-blur-md transition duration-300 hover:bg-white hover:text-black focus:scale-100 focus:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary group-hover:scale-100 group-hover:opacity-100 group-focus-within:scale-100 group-focus-within:opacity-100" href={disabled ? undefined : playHref} aria-label={`Play ${label}`} aria-disabled={disabled} onclick={(event) => { if (disabled) event.preventDefault(); }}>
      <svg class="size-5 translate-x-px" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M5 3.7a1 1 0 0 1 1.54-.84l9 6.3a1 1 0 0 1 0 1.68l-9 6.3A1 1 0 0 1 5 16.3z" /></svg>
    </a>
    {#if onClearProgress}
      <button
        class="media-card-action absolute bottom-4 left-2 z-10 grid size-8 place-items-center border border-white/25 bg-black/70 text-white opacity-0 backdrop-blur-md transition-colors hover:border-white/70 hover:bg-white hover:text-black focus:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary group-hover:opacity-100 group-focus-within:opacity-100"
        data-spatial-ignore
        aria-label={`Clear watching progress for ${label}`}
        title="Clear progress"
        onclick={() => onClearProgress(item)}
      >
        <svg class="size-4" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" d="M4.25 7.25V3.8m0 3.45H7.7M4.55 7.1a6 6 0 1 1-.3 5.25" />
        </svg>
      </button>
    {/if}
  </div>
  <a class="media-card-link block focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary" href={disabled ? undefined : href} aria-label={`View details for ${label}`} aria-disabled={disabled} onclick={(event) => { if (disabled) event.preventDefault(); }}>
    <span class="media-card-meta block">
      <span class="media-card-title block truncate">{episodeCard ? item.episodeTitle : item.title}</span>
      <span class="media-card-detail block truncate">{detail}</span>
    </span>
  </a>
  {#if onLibraryChange}
    <button
      class="media-card-action absolute right-2 top-2 grid size-8 place-items-center border border-white/25 bg-black/70 text-base text-white backdrop-blur-md transition hover:border-white/70 hover:bg-white hover:text-black focus:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary group-hover:opacity-100"
      class:opacity-0={!inLibrary}
      class:opacity-100={inLibrary}
      data-spatial-ignore
      aria-label={inLibrary ? `Remove ${item.title} from library` : `Add ${item.title} to library`}
      aria-pressed={inLibrary}
      title={inLibrary ? 'In library' : 'Add to library'}
      onclick={() => onLibraryChange(item, !inLibrary)}
    >
      <svg class="size-4" viewBox="0 0 20 20" fill={inLibrary ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.7" aria-hidden="true">
        <path stroke-linejoin="round" d="M5.25 3.25h9.5v13.5L10 13.8l-4.75 2.95V3.25Z" />
      </svg>
    </button>
  {/if}
  {#if onWatched}
    <button
      class="media-card-action absolute left-2 top-2 grid size-8 place-items-center border border-white/25 bg-black/70 text-sm text-white opacity-0 backdrop-blur-md transition hover:border-white/70 hover:bg-white hover:text-black focus:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary group-hover:opacity-100 group-focus-within:opacity-100"
      data-spatial-ignore
      aria-label={`Mark ${label} watched`}
      title="Mark watched"
      onclick={() => onWatched(item)}
    >✓</button>
  {/if}
</article>

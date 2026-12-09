'use strict';

const byId = (id) => document.getElementById(id);
const grid = byId('grade');
const media = byId('video');
const player = byId('reproducao');
const watchControls = byId('controles-video');
const seek = byId('video-posicao');
const qualitySelect = byId('video-qualidade');
const nativeHls = Boolean(media.canPlayType('application/vnd.apple.mpegurl'));
const appleTablet = /iPad/i.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
let tvMode = false;
let watchTimer;
let previewingSeek = false;
let streamEvents;
let adaptivePlayer;
let hlsScript;
let requestedQuality = 'auto';
let streamMode = 'auto';
let savedQuality = 'auto';
let pendingPosition;
let pendingAutoplay;
let pickedQuality;
const canUseHls = nativeHls || 'MediaSource' in window || 'ManagedMediaSource' in window;
try { savedQuality = localStorage.getItem('sala.qualidade') || 'auto'; } catch {}
if (!/^(?:auto|original|\d{2,4})$/.test(savedQuality)) savedQuality = 'auto';
const uploadDialog = byId('envio');
const search = byId('busca');
const sort = byId('ordenar');
const fichaDialog = byId('ficha-dialog');
const tmdbDialog = byId('tmdb-dialog');
const routes = { inicio: 'Minha biblioteca', filmes: 'Filmes', series: 'Séries', favoritos: 'Favoritos' };
let library = [];
let active;
let upload;
let listening;
let lastSaved;
let loaded = false;
let tmdbInfo = { configured: false, local: false };
let fichaItem;
let fichaSearch;
let currentAccount;
const isAdmin = () => currentAccount?.role === 'admin';
const accountsDialog = byId('contas-dialog');

function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value) node.textContent = value;
  return node;
}

function message(id, value) {
  const banner = byId(id);
  banner.textContent = value;
  banner.hidden = !value;
}

function currentRoute() {
  const route = location.hash.slice(1);
  return Object.hasOwn(routes, route) ? route : 'inicio';
}

function stripAccents(value) {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

function inProgress(item) {
  return item.position >= 5 && item.duration - item.position > 8;
}

function card(item, sampleIndex) {
  const example = Number.isInteger(sampleIndex);
  const container = element('article', 'card');
  const launch = element(example ? 'div' : 'button', 'card-open');
  const art = element('span', 'art' + (example ? ' p' + sampleIndex : ''));
  const fallback = element('span', 'coverless');
  if (!example) {
    fallback.append(element('span', '', '▷'), element('b', '', item.format));
    fallback.setAttribute('aria-hidden', 'true');
    const image = posterSource(item);
    if (image) {
      const cover = element('img');
      cover.alt = '';
      cover.loading = 'lazy';
      cover.addEventListener('error', () => cover.replaceWith(fallback), { once: true });
      cover.src = image;
      art.append(cover);
    } else art.append(fallback);
    launch.type = 'button';
    launch.setAttribute('aria-label', (inProgress(item) ? 'Continuar ' : 'Assistir ') + item.title);
    launch.addEventListener('click', () => openVideo(item));
    const play = element('span', 'play-badge', '▶');
    play.setAttribute('aria-hidden', 'true');
    art.append(play);
    if (inProgress(item)) {
      const progress = element('progress', 'progress-line');
      progress.max = item.duration;
      progress.value = item.position;
      progress.setAttribute('aria-label', 'Progresso de reprodução');
      art.append(progress);
    }
  }
  art.append(element('strong', 'card-meta', item.title));
  launch.append(art, element('div', 'card-sub', [item.group, item.year, item.format].filter(Boolean).join(' · ')));
  container.append(launch);
  if (!example) {
    const details = element('button', 'card-ficha', 'Ficha');
    details.type = 'button';
    details.setAttribute('aria-label', 'Ficha de ' + item.title);
    details.addEventListener('click', () => openFicha(item));
    container.append(details);
    const favorite = element('button', 'favorite', item.favorite ? '★' : '☆');
    favorite.type = 'button';
    favorite.setAttribute('aria-pressed', String(Boolean(item.favorite)));
    favorite.setAttribute('aria-label', 'Favoritar ' + item.title);
    favorite.addEventListener('click', () => changeFavorite(item, favorite));
    container.append(favorite);
  }
  return container;
}

function render() {
  const route = currentRoute();
  const query = stripAccents(search.value.trim());
  const show = library.filter((item) => {
    if (route === 'filmes' && item.series) return false;
    if (route === 'series' && !item.series) return false;
    if (route === 'favoritos' && !item.favorite) return false;
    return stripAccents([item.title, item.sourceTitle, item.group, item.year, ...(item.ficha?.genres || [])].join(' ')).includes(query);
  });
  if (sort.value === 'titulo') show.sort((a, b) => a.title.localeCompare(b.title, 'pt-BR'));
  byId('titulo').textContent = routes[route];
  document.querySelectorAll('nav a').forEach((link) => {
    if (link.hash === '#' + route) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  byId('contagem').textContent = loaded ? show.length + (show.length === 1 ? ' vídeo' : ' vídeos') : 'Biblioteca indisponível';
  grid.replaceChildren(...show.map((item) => card(item)));
  const resumes = (route === 'inicio' && !query ? library.filter(inProgress) : [])
    .sort((a, b) => b.watchedAt - a.watchedAt).slice(0, 6);
  byId('continuar').hidden = !resumes.length;
  byId('progresso').replaceChildren(...resumes.map((item) => card(item)));
  byId('vazio').hidden = !loaded || show.length > 0;
  byId('amostra').hidden = !loaded || library.length > 0 || route !== 'inicio' || Boolean(query);
  const blank = {
    inicio: ['Adicione seu primeiro filme', 'Envie pelo site ou coloque um vídeo na pasta Filmes do PC.'],
    filmes: ['Nenhum filme ainda', 'Envie um vídeo ou copie um arquivo para a pasta Filmes.'],
    series: ['Nenhuma série ainda', 'No PC, coloque os episódios em Filmes / Séries / Nome da série.'],
    favoritos: ['Nenhum favorito ainda', 'Marque a estrela na capa para guardar um vídeo aqui.'],
  };
  let [title, description] = query ? ['Nenhum resultado', 'Experimente buscar pelo nome do vídeo.'] : blank[route];
  if (!query && !isAdmin() && ['inicio', 'filmes', 'series'].includes(route)) {
    title = route === 'series' ? 'Nenhuma série ainda' : 'Nenhum vídeo aqui ainda';
    description = 'Os vídeos adicionados pelo administrador aparecem aqui.';
  }
  byId('vazio-titulo').textContent = title;
  byId('vazio-texto').textContent = description;
  byId('primeiro-envio').hidden = !isAdmin() || Boolean(query) || !['inicio', 'filmes'].includes(route);
  byId('amostra').hidden = byId('amostra').hidden || !isAdmin();
}

async function refresh() {
  try {
    const response = await fetch('/api/biblioteca');
    if (!response.ok) throw new Error();
    library = await response.json();
    loaded = true;
    message('aviso', '');
  } catch {
    loaded = false;
    message('aviso', 'Não foi possível carregar a biblioteca. Confira se o servidor do PC está rodando e recarregue esta página.');
  }
  render();
}

function update(id, value) {
  return fetch('/estado/' + id, {
    method: 'POST', body: JSON.stringify(value), keepalive: true,
    headers: { 'Content-Type': 'application/json' },
  }).then((response) => {
    if (!response.ok) throw new Error();
    return response.json();
  });
}

async function changeFavorite(item, button) {
  button.disabled = true;
  try {
    const result = await update(item.id, { favorite: !item.favorite });
    const currentItem = library.find((entry) => entry.id === item.id);
    if (currentItem) currentItem.favorite = result.favorite;
    render();
  } catch {
    message('aviso', 'Não foi possível salvar o favorito. Tente novamente.');
  } finally {
    button.disabled = false;
  }
}

function openVideo(item) {
  active = item;
  lastSaved = undefined;
  previewingSeek = false;
  setTvMode(false);
  listening = new AbortController();
  const options = { signal: listening.signal };
  byId('video-titulo').textContent = item.title;
  byId('video-info').textContent = [item.group, item.year, item.format].filter(Boolean).join(' · ');
  message('video-aviso', '');
  byId('video-qualidade-atual').textContent = '';
  const image = posterSource(item);
  if (image) media.poster = image;
  message('video-sinopse', item.ficha?.description || '');
  if (item.subtitle) {
    const track = element('track');
    track.kind = 'subtitles';
    track.label = 'Português';
    track.srclang = 'pt';
    track.src = '/legenda/' + item.id;
    media.append(track);
  }
  player.showModal();
  const from = inProgress(item) ? item.position : 0;
  pickedQuality = false;
  const initial = canUseHls && savedQuality !== 'original' ? 'auto' : 'original';
  requestedQuality = initial;
  populateQualities([]);
  loadQuality(item, initial, from, true);
  loadQualityChoices(item, options.signal);
}

function populateQualities(levels) {
  const values = canUseHls ? [['auto', 'Automática'], ...levels.map((height) => [String(height), height + 'p'])] : [];
  values.push(['original', 'Original']);
  qualitySelect.replaceChildren(...values.map(([value, label]) => {
    const option = element('option', '', label);
    option.value = value;
    return option;
  }));
  qualitySelect.value = values.some(([value]) => value === requestedQuality) ? requestedQuality : 'auto';
}

async function loadQualityChoices(item, signal) {
  if (!canUseHls) return;
  try {
    const data = await metadataApi('/api/qualidades/' + item.id, { signal });
    if (signal.aborted || active?.id !== item.id) return;
    populateQualities(data.variants);
    if (!pickedQuality && requestedQuality === 'auto' && data.variants.includes(Number(savedQuality))) applyQuality(savedQuality);
  } catch {
    if (signal.aborted || active?.id !== item.id) return;
    if (requestedQuality !== 'original') {
      requestedQuality = 'original';
      populateQualities([]);
      loadQuality(item, 'original', pendingPosition ?? media.currentTime, wantsPlayback(), 'O PC não conseguiu preparar a qualidade adaptativa. Reproduzindo o original.');
    }
  }
}

function hlsLibrary() {
  if (!hlsScript) {
    hlsScript = new Promise((resolve, reject) => {
      const script = element('script');
      script.src = '/assets/hls.min.js';
      script.addEventListener('load', () => window.Hls?.isSupported() ? resolve(window.Hls) : reject(new Error('HLS indisponível neste navegador.')));
      script.addEventListener('error', reject);
      document.head.append(script);
    }).catch((error) => { hlsScript = undefined; throw error; });
  }
  return hlsScript;
}

function updateQualityDisplay() {
  const height = media.videoHeight;
  byId('video-qualidade-atual').textContent = height ? 'Agora ' + height + 'p' : '';
}

function wantsPlayback() {
  return pendingPosition === undefined ? !media.paused : pendingAutoplay;
}

function loadQuality(item, selected, position, autoplay, notice = '') {
  streamEvents?.abort();
  adaptivePlayer?.destroy();
  adaptivePlayer = undefined;
  streamEvents = new AbortController();
  const { signal } = streamEvents;
  const playback = () => { if (autoplay && !signal.aborted) media.play().catch(() => {}); };
  const subtitles = availableCaption()?.mode === 'showing';
  pendingPosition = position;
  pendingAutoplay = autoplay;
  streamMode = selected;
  byId('video-qualidade-atual').textContent = '';
  media.removeAttribute('src');
  media.load();
  message('video-aviso', notice || (selected === 'original' ? '' : 'Preparando vídeo nesta qualidade…'));

  function fallback() {
    if (signal.aborted || active?.id !== item.id) return;
    if (selected === 'original') {
      pendingPosition = undefined;
      message('video-aviso', 'Este vídeo não pôde ser reproduzido.');
      revealWatchControls();
      return;
    }
    requestedQuality = 'original';
    qualitySelect.value = 'original';
    loadQuality(item, 'original', pendingPosition ?? media.currentTime, wantsPlayback(),
      'A qualidade selecionada falhou. O player voltou ao original.');
  }
  media.addEventListener('error', fallback, { once: true, signal });
  media.addEventListener('loadedmetadata', () => {
    if (position > 0 && position < media.duration && Math.abs(media.currentTime - position) > 0.3) {
      media.currentTime = position;
    }
    pendingPosition = undefined;
    if (subtitles) {
      const caption = availableCaption();
      if (caption) caption.mode = 'showing';
    }
    updateQualityDisplay();
    playback();
  }, { once: true, signal });
  media.addEventListener('loadeddata', () => { if (!notice) message('video-aviso', ''); }, { once: true, signal });
  if (selected === 'original' || nativeHls) {
    media.src = selected === 'original' ? '/video/' + item.id :
      '/hls/' + item.id + '/' + (selected === 'auto' ? 'master' : selected) + '.m3u8';
    playback();
    return;
  }
  hlsLibrary().then((Hls) => {
    if (signal.aborted) return;
    const instance = new Hls({ autoStartLoad: false, startLevel: 0, maxBufferLength: 24, maxMaxBufferLength: 48 });
    adaptivePlayer = instance;
    instance.on(Hls.Events.ERROR, (_event, result) => { if (result.fatal) fallback(); });
    instance.on(Hls.Events.MANIFEST_PARSED, () => {
      if (signal.aborted) return;
      const fixed = instance.levels.findIndex((level) => String(level.height) === requestedQuality);
      instance.startLevel = fixed < 0 ? 0 : fixed;
      if (fixed >= 0) instance.loadLevel = fixed;
      instance.startLoad(position);
      playback();
    });
    instance.attachMedia(media);
    instance.loadSource('/hls/' + item.id + '/master.m3u8');
  }).catch(() => fallback());
}

function applyQuality(value) {
  if (!active) return;
  requestedQuality = value;
  qualitySelect.value = value;
  if (adaptivePlayer && requestedQuality !== 'original' && streamMode !== 'original' && adaptivePlayer.levels.length) {
    adaptivePlayer.nextLevel = adaptivePlayer.levels.findIndex((level) => String(level.height) === requestedQuality);
    return;
  }
  loadQuality(active, requestedQuality, pendingPosition ?? media.currentTime, wantsPlayback());
}

qualitySelect.addEventListener('change', () => {
  pickedQuality = true;
  savedQuality = qualitySelect.value;
  try { localStorage.setItem('sala.qualidade', savedQuality); } catch {}
  applyQuality(savedQuality);
});
media.addEventListener('resize', updateQualityDisplay);

function setTvMode(enabled) {
  tvMode = enabled;
  player.classList.toggle('tv-mode', enabled && !appleTablet);
  player.classList.toggle('tv-inline', enabled && appleTablet);
  const custom = enabled || appleTablet;
  // Keep Safari's presentation flags stable when changing the iPad layout.
  if (media.controls === custom) media.controls = !custom;
  if (media.hasAttribute('disableremoteplayback') !== custom) {
    media.toggleAttribute('disableremoteplayback', custom);
    if (custom) media.setAttribute('x-webkit-airplay', 'deny');
    else media.removeAttribute('x-webkit-airplay');
  }
  watchControls.hidden = !custom;
  byId('sair-modo-tv').hidden = !enabled;
  syncWatchControls();
  revealWatchControls();
}

function revealWatchControls() {
  clearTimeout(watchTimer);
  player.classList.remove('controls-sumidos');
  if (tvMode && !appleTablet && !media.paused && !media.error && !previewingSeek) {
    watchTimer = setTimeout(() => player.classList.add('controls-sumidos'), 3300);
  }
}

function watchTime(value) {
  const seconds = Math.floor(Math.max(0, value || 0));
  const minutes = String(Math.floor(seconds / 60) % 60);
  const tail = String(seconds % 60).padStart(2, '0');
  const hours = Math.floor(seconds / 3600);
  return hours ? hours + ':' + minutes.padStart(2, '0') + ':' + tail : minutes + ':' + tail;
}

function availableCaption() {
  return Array.from(media.textTracks).find((track) => ['captions', 'subtitles'].includes(track.kind));
}

function syncWatchControls() {
  if (watchControls.hidden) return;
  const duration = Number.isFinite(media.duration) ? media.duration : 0;
  seek.disabled = !duration;
  seek.max = String(duration);
  if (!previewingSeek) seek.value = String(Math.min(duration, media.currentTime));
  const timestamp = watchTime(Number(seek.value));
  const total = watchTime(duration);
  seek.setAttribute('aria-valuetext', timestamp + ' de ' + total);
  byId('video-tempo').textContent = timestamp + ' / ' + total;
  byId('video-play').textContent = media.paused ? 'Reproduzir' : 'Pausar';
  byId('video-som').setAttribute('aria-pressed', String(media.muted));
  const caption = availableCaption();
  byId('video-legenda').hidden = !caption;
  byId('video-legenda').setAttribute('aria-pressed', String(caption?.mode === 'showing'));
}

byId('abrir-modo-tv').addEventListener('click', () => {
  setTvMode(true);
  byId('sair-modo-tv').focus({ preventScroll: true });
});
function exitTvMode() {
  setTvMode(false);
  byId('abrir-modo-tv').focus({ preventScroll: true });
}
byId('sair-modo-tv').addEventListener('click', exitTvMode);
player.addEventListener('cancel', (event) => {
  if (!tvMode) return;
  event.preventDefault();
  exitTvMode();
});
for (const event of ['pointerdown', 'pointermove', 'focusin', 'keydown']) {
  player.addEventListener(event, () => { if (tvMode) revealWatchControls(); });
}
byId('video-play').addEventListener('click', () => {
  if (media.paused) media.play().catch(() => {});
  else media.pause();
});
byId('video-som').addEventListener('click', () => { media.muted = !media.muted; });
byId('video-legenda').addEventListener('click', () => {
  const caption = availableCaption();
  if (caption) caption.mode = caption.mode === 'showing' ? 'disabled' : 'showing';
  syncWatchControls();
});
seek.addEventListener('input', () => {
  previewingSeek = true;
  syncWatchControls();
  revealWatchControls();
});
seek.addEventListener('change', () => {
  if (Number.isFinite(media.duration)) media.currentTime = Number(seek.value);
  previewingSeek = false;
  syncWatchControls();
  revealWatchControls();
});
seek.addEventListener('blur', () => {
  previewingSeek = false;
  syncWatchControls();
  revealWatchControls();
});
for (const event of ['loadedmetadata', 'durationchange', 'timeupdate', 'volumechange', 'emptied']) {
  media.addEventListener(event, syncWatchControls);
}
for (const event of ['play', 'pause', 'ended']) {
  media.addEventListener(event, () => { syncWatchControls(); revealWatchControls(); });
}
for (const event of ['addtrack', 'removetrack', 'change']) media.textTracks.addEventListener(event, syncWatchControls);
setTvMode(false);

function saveProgress(force = false) {
  if (!active || pendingPosition !== undefined || !Number.isFinite(media.duration) || media.readyState < 1) return;
  if (!force && (media.currentTime < 5 || Math.abs(media.currentTime - (lastSaved ?? 0)) < 10)) return;
  if (media.currentTime === lastSaved || (lastSaved === undefined && media.currentTime < 1 && !media.ended)) return;
  const item = active;
  const current = media.currentTime;
  const change = { position: current, duration: media.duration };
  lastSaved = current;
  Object.assign(item, change, { watchedAt: Date.now() });
  const libraryItem = library.find((entry) => entry.id === item.id);
  if (libraryItem) Object.assign(libraryItem, change, { watchedAt: item.watchedAt });
  update(item.id, change).catch(() => {
    if (active?.id === item.id && lastSaved === current) lastSaved = undefined;
    message('aviso', 'A posição do vídeo ainda não foi sincronizada.');
  });
}

media.addEventListener('timeupdate', () => saveProgress());
for (const event of ['pause', 'ended', 'seeked']) media.addEventListener(event, () => saveProgress(true));
window.addEventListener('pagehide', () => saveProgress(true));
player.addEventListener('close', () => {
  saveProgress(true);
  active = undefined;
  listening?.abort();
  streamEvents?.abort();
  adaptivePlayer?.destroy();
  adaptivePlayer = undefined;
  pendingPosition = undefined;
  media.pause();
  media.removeAttribute('src');
  media.removeAttribute('poster');
  media.replaceChildren();
  media.load();
  setTvMode(false);
  render();
});
byId('fechar-video').addEventListener('click', () => player.close());

function showUpload() {
  if (!isAdmin()) return;
  byId('envio-form').reset();
  byId('envio-progresso').hidden = true;
  message('envio-aviso', '');
  uploadDialog.showModal();
}

function closeUpload() { uploadDialog.close(); }
byId('abrir-envio').addEventListener('click', showUpload);
byId('primeiro-envio').addEventListener('click', showUpload);
byId('fechar-envio').addEventListener('click', closeUpload);
byId('cancelar-envio').addEventListener('click', closeUpload);
uploadDialog.addEventListener('close', () => upload?.abort());
byId('envio-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const file = byId('arquivo').files[0];
  if (!file || upload) return;
  if (file.size > 30 * 1024 ** 3) return message('envio-aviso', 'O limite é de 30 GiB por vídeo.');
  const button = byId('enviar');
  const progress = byId('envio-progresso');
  const request = new XMLHttpRequest();
  upload = request;
  progress.value = 0;
  progress.hidden = false;
  button.disabled = true;
  byId('arquivo').disabled = true;
  message('envio-aviso', 'Enviando para o seu PC…');
  request.open('POST', '/api/upload');
  request.responseType = 'json';
  request.setRequestHeader('Content-Type', 'application/octet-stream');
  request.setRequestHeader('X-Film-Name', encodeURIComponent(file.name));
  request.upload.addEventListener('progress', (event) => {
    if (event.lengthComputable) progress.value = event.loaded / event.total * 100;
  });
  request.addEventListener('load', async () => {
    if (request.status !== 201) {
      message('envio-aviso', request.response?.error || 'O arquivo não pôde ser enviado.');
      return;
    }
    upload = undefined;
    uploadDialog.close();
    search.value = '';
    location.hash = 'inicio';
    await refresh();
    if (loaded) {
      message('aviso', 'Vídeo adicionado à biblioteca.');
      const added = library.find((item) => item.id === request.response?.id);
      if (added && tmdbInfo.configured) openFicha(added, true);
    }
  });
  request.addEventListener('error', () => message('envio-aviso', 'A conexão com o PC foi interrompida. Tente novamente.'));
  request.addEventListener('loadend', () => {
    upload = undefined;
    button.disabled = false;
    byId('arquivo').disabled = false;
    progress.hidden = true;
  });
  request.send(file);
});

function tmdbImage(image, size = 'w342') {
  return image ? 'https://image.tmdb.org/t/p/' + size + image : '';
}

function posterSource(item) {
  if (item.localCover) return '/poster/' + item.id;
  return tmdbImage(item.ficha?.poster) || (item.poster ? '/poster/' + item.id : '');
}

async function metadataApi(url, options = {}) {
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Não foi possível concluir a operação.');
  return data;
}

function metadataPost(url, data) {
  return metadataApi(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
}

async function loadTmdbStatus() {
  try { tmdbInfo = await metadataApi('/api/tmdb/status'); }
  catch { tmdbInfo = { configured: false, local: false }; }
  byId('abrir-tmdb').hidden = !tmdbInfo.local;
}

async function loadAccount() {
  try { currentAccount = await metadataApi('/api/conta'); }
  catch { return; }
  byId('conta-ativa').textContent = currentAccount.name;
  byId('abrir-contas').hidden = !isAdmin();
  byId('abrir-envio').hidden = !isAdmin();
  if (loaded) render();
}

function fillFicha(item) {
  const ficha = item.ficha || {};
  byId('ficha-nome').value = item.title;
  byId('ficha-ano').value = item.year || '';
  byId('ficha-sinopse').value = ficha.description || '';
  byId('ficha-elenco').value = (ficha.cast || []).join(', ');
  byId('ficha-generos').value = (ficha.genres || []).join(', ');
  byId('ficha-capa-local').value = '';
  byId('ficha-limpar').checked = false;
  byId('ficha-limpar-label').hidden = !item.localCover;
  const posters = ficha.posters || [];
  const select = byId('ficha-capas');
  const unset = element('option', '', 'Sem capa do TMDB');
  unset.value = '';
  select.replaceChildren(unset, ...posters.map((poster, index) => {
    const option = element('option', '', 'Capa ' + (index + 1));
    option.value = poster;
    return option;
  }));
  select.value = ficha.poster || '';
  byId('ficha-capas-label').hidden = !posters.length;
  showCoverPreview(posterSource(item));
}

function showCoverPreview(url) {
  const preview = byId('ficha-imagem');
  preview.hidden = !url;
  if (url) preview.src = url;
  else preview.removeAttribute('src');
}

function openFicha(item, autoSearch = false) {
  fichaItem = item;
  byId('ficha-arquivo').textContent = item.sourceTitle || item.title;
  byId('tmdb-busca').hidden = !isAdmin();
  byId('ficha-form').hidden = !isAdmin();
  byId('ficha-leitura').hidden = isAdmin();
  if (!isAdmin()) {
    const image = posterSource(item);
    const cover = byId('leitura-capa');
    cover.hidden = !image;
    if (image) cover.src = image;
    else cover.removeAttribute('src');
    byId('leitura-titulo').textContent = item.title;
    byId('leitura-info').textContent = [item.group, item.year, ...(item.ficha?.genres || [])].filter(Boolean).join(' · ');
    byId('leitura-sinopse').textContent = item.ficha?.description || 'Sem sinopse disponível.';
    const cast = item.ficha?.cast?.join(', ');
    message('leitura-elenco', cast ? 'Elenco · ' + cast : '');
    fichaDialog.showModal();
    return;
  }
  byId('tmdb-titulo').value = item.suggestion?.title || item.title;
  byId('tmdb-ano').value = item.suggestion?.year || '';
  byId('tmdb-resultados').replaceChildren();
  byId('buscar-tmdb').disabled = !tmdbInfo.configured;
  message('tmdb-busca-aviso', tmdbInfo.configured ? '' : 'Configure o TMDB no PC para habilitar a busca. Você já pode editar a ficha abaixo.');
  message('ficha-aviso', '');
  fillFicha(item);
  fichaDialog.showModal();
  if (autoSearch && tmdbInfo.configured) byId('tmdb-busca').requestSubmit();
}

function updateItem(item) {
  const index = library.findIndex((entry) => entry.id === item.id);
  if (index !== -1) library[index] = item;
  if (fichaItem?.id === item.id) {
    fichaItem = item;
    fillFicha(item);
  }
  render();
}

function resultButton(item, entry) {
  const button = element('button', 'metadata-result');
  button.type = 'button';
  button.setAttribute('aria-label', 'Importar ' + [entry.title, entry.year].filter(Boolean).join(' '));
  if (entry.poster) {
    const image = element('img');
    image.alt = '';
    image.src = tmdbImage(entry.poster, 'w92');
    button.append(image);
  }
  const title = element('span');
  title.append(element('strong', '', entry.title), element('small', '', [entry.year, entry.originalTitle !== entry.title ? entry.originalTitle : ''].filter(Boolean).join(' · ')));
  button.append(title);
  button.addEventListener('click', async () => {
    const results = byId('tmdb-resultados');
    const buttons = [...results.querySelectorAll('button')];
    buttons.forEach((control) => { control.disabled = true; });
    try {
      updateItem(await metadataPost('/api/tmdb-importar/' + item.id, { tmdbId: entry.id }));
      if (fichaItem?.id === item.id) {
        results.replaceChildren();
        message('tmdb-busca-aviso', 'Ficha importada do TMDB.');
      }
    } catch (error) {
      if (fichaItem?.id === item.id) message('tmdb-busca-aviso', error.message);
    } finally {
      buttons.forEach((control) => { control.disabled = false; });
    }
  });
  return button;
}

byId('tmdb-busca').addEventListener('submit', async (event) => {
  event.preventDefault();
  const item = fichaItem;
  if (!item || !tmdbInfo.configured) return;
  fichaSearch?.abort();
  const controller = new AbortController();
  fichaSearch = controller;
  const results = byId('tmdb-resultados');
  results.replaceChildren();
  message('tmdb-busca-aviso', 'Buscando no TMDB…');
  const params = new URLSearchParams({ q: byId('tmdb-titulo').value.trim(), ano: byId('tmdb-ano').value.trim() });
  try {
    const list = await metadataApi('/api/tmdb-busca/' + item.id + '?' + params, { signal: controller.signal });
    if (controller.signal.aborted || fichaItem?.id !== item.id) return;
    results.replaceChildren(...list.map((entry) => resultButton(item, entry)));
    message('tmdb-busca-aviso', list.length ? 'Escolha a ficha pelo título e pelo ano.' : 'Nenhum resultado. Tente outro título ou faça a busca sem o ano.');
  } catch (error) {
    if (!controller.signal.aborted && fichaItem?.id === item.id) message('tmdb-busca-aviso', error.message);
  }
});

byId('ficha-capas').addEventListener('change', (event) => showCoverPreview(tmdbImage(event.target.value)));
byId('fechar-ficha').addEventListener('click', () => fichaDialog.close());
fichaDialog.addEventListener('close', () => { fichaSearch?.abort(); fichaItem = undefined; });
function playFicha() {
  const item = fichaItem;
  fichaDialog.close();
  if (item) openVideo(item);
}
byId('ficha-assistir').addEventListener('click', playFicha);
byId('leitura-assistir').addEventListener('click', playFicha);
byId('ficha-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const item = fichaItem;
  if (!item) return;
  const button = byId('salvar-ficha');
  const file = byId('ficha-capa-local').files[0];
  if (file && file.size > 8 * 1024 ** 2) return message('ficha-aviso', 'A capa deve ter no máximo 8 MiB.');
  const data = {
    title: byId('ficha-nome').value, year: byId('ficha-ano').value, description: byId('ficha-sinopse').value,
    genres: byId('ficha-generos').value.split(','), cast: byId('ficha-elenco').value.split(','),
    poster: byId('ficha-capas').value, removeLocalCover: byId('ficha-limpar').checked && !file,
  };
  button.disabled = true;
  try {
    if (file) await metadataApi('/api/ficha-capa/' + item.id, { method: 'POST', body: file });
    updateItem(await metadataPost('/api/ficha/' + item.id, data));
    if (fichaItem?.id === item.id) message('ficha-aviso', 'Ficha salva.');
  } catch (error) {
    if (fichaItem?.id === item.id) message('ficha-aviso', error.message);
  } finally { button.disabled = false; }
});

byId('abrir-tmdb').addEventListener('click', () => {
  message('tmdb-config-aviso', tmdbInfo.configured ? 'TMDB conectado. Você pode substituir o token.' : '');
  tmdbDialog.showModal();
});
byId('fechar-tmdb').addEventListener('click', () => tmdbDialog.close());
tmdbDialog.addEventListener('close', () => byId('tmdb-config').reset());
byId('tmdb-config').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = byId('salvar-tmdb');
  button.disabled = true;
  message('tmdb-config-aviso', 'Validando o token com o TMDB…');
  try {
    await metadataPost('/api/tmdb/config', { token: byId('tmdb-token').value.trim() });
    byId('tmdb-token').value = '';
    await loadTmdbStatus();
    message('tmdb-config-aviso', 'TMDB conectado. Abra a ficha de um vídeo para buscar.');
  } catch (error) {
    message('tmdb-config-aviso', error.message);
  } finally { button.disabled = false; }
});
byId('abrir-creditos').addEventListener('click', () => byId('creditos').showModal());
byId('fechar-creditos').addEventListener('click', () => byId('creditos').close());

async function listAccounts() {
  const entries = await metadataApi('/api/contas');
  byId('contas-lista').replaceChildren(...entries.map((entry) => {
    const row = element('li');
    const kind = entry.role === 'admin' ? 'Administrador' : 'Espectador';
    row.append(element('strong', '', entry.name), element('span', 'muted', entry.username + ' · ' + kind));
    return row;
  }));
}

byId('abrir-contas').addEventListener('click', async () => {
  if (!isAdmin()) return;
  byId('contas-lista').replaceChildren();
  byId('contas-form').reset();
  message('contas-aviso', '');
  accountsDialog.showModal();
  try { await listAccounts(); }
  catch (error) { message('contas-aviso', error.message); }
});
byId('fechar-contas').addEventListener('click', () => accountsDialog.close());
accountsDialog.addEventListener('close', () => byId('contas-form').reset());
byId('contas-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!isAdmin()) return;
  const button = byId('salvar-conta');
  button.disabled = true;
  try {
    const entry = await metadataPost('/api/contas', {
      name: byId('conta-nome').value,
      username: byId('conta-usuario').value,
      password: byId('conta-senha').value,
    });
    byId('contas-form').reset();
    await listAccounts();
    message('contas-aviso', 'Conta criada. O usuário para entrar é ' + entry.username + '.');
  } catch (error) {
    message('contas-aviso', error.message);
  } finally { button.disabled = false; }
});

const examples = [
  ['Além do Gelo', '2025'], ['Última Saída', '2024'], ['Terra de Sal', '2025'],
  ['Órbita Perdida', '2026'], ['Refúgio', '2023'], ['Depois da Chuva', '2025'],
  ['Mar de Ferro', '2024'], ['A Última Fronteira', '2026'],
];
byId('amostra-grade').replaceChildren(...examples.map(([title, year], index) => card({ title, year }, index)));
window.addEventListener('hashchange', render);
window.addEventListener('focus', () => {
  if (!player.open && !uploadDialog.open && !fichaDialog.open && !tmdbDialog.open && !accountsDialog.open) {
    refresh();
    loadTmdbStatus();
  }
});
search.addEventListener('input', render);
sort.addEventListener('change', render);
refresh();
loadTmdbStatus();
loadAccount();

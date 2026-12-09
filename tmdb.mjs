import { readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const imagePath = /^\/[a-zA-Z0-9_-]+\.(?:jpg|png|webp)$/;
const yearFormat = /^(?:18|19|20|21)\d{2}$/;
const text = (value, limit) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
const validImage = (value) => typeof value === 'string' && imagePath.test(value);
const yearOf = (value) => text(value, 4);

function failure(status, message) {
  return Object.assign(new Error(message), { status });
}

export function filmSuggestion(item) {
  const episode = item.series && /(?:^|[^a-z\d])s(\d{1,2})[ ._-]*e(\d{1,3})(?=$|[^\d])/i.exec(item.title);
  const source = item.series && item.group ? item.group.split(' / ')[0] : item.title;
  const stripped = source.split(/\b(?:2160p|1080p|720p|480p|x264|x265|h264|h265|hevc|remux|bluray|web[ .-]?dl)\b/i)[0].trim();
  const year = /(?:^|\s)\(?(18\d{2}|19\d{2}|20\d{2}|21\d{2})\)?$/.exec(stripped);
  const title = (year?.index ? stripped.slice(0, year.index).trim() : stripped) || source;
  return { title, year: item.series ? (year?.[1] && year.index > 0 ? year[1] : '') : (item.year || (year?.index ? year[1] : '')),
    episode: episode ? { season: Number(episode[1]), number: Number(episode[2]) } : undefined };
}

export async function openTmdb(configFile) {
  let token = '';
  try { token = text(JSON.parse(await readFile(configFile, 'utf8')).token, 2048); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }

  async function get(endpoint, query = {}, credential = token) {
    if (!credential) throw failure(503, 'Configure o TMDB neste PC para buscar fichas.');
    const url = new URL('https://api.themoviedb.org/3/' + endpoint);
    url.search = new URLSearchParams({ language: 'pt-BR', ...query }).toString();
    const headers = { Accept: 'application/json' };
    if (/^[a-f\d]{32}$/i.test(credential)) url.searchParams.set('api_key', credential);
    else headers.Authorization = 'Bearer ' + credential;
    let response;
    try { response = await fetch(url, { headers, signal: AbortSignal.timeout(9000), redirect: 'error' }); }
    catch { throw failure(502, 'Não foi possível conectar ao TMDB. Tente novamente.'); }
    if ([401, 403].includes(response.status)) throw failure(422, 'O TMDB recusou a chave. Confira o token de leitura.');
    if (response.status === 404) throw failure(404, 'O TMDB não encontrou esta ficha.');
    if (response.status === 429) throw failure(503, 'O TMDB limitou as buscas temporariamente. Tente mais tarde.');
    if (!response.ok) throw failure(502, 'O TMDB está indisponível. Tente novamente.');
    return response.json();
  }

  return {
    configured: () => Boolean(token),
    async configure(value) {
      const incoming = text(value, 2048);
      if (!/^(?:[a-f\d]{32}|[a-z\d_.-]{40,2048})$/i.test(incoming)) throw failure(400, 'Cole uma chave ou token de leitura do TMDB.');
      await get('configuration', {}, incoming);
      const temporary = configFile + '.' + randomUUID() + '.tmp';
      await writeFile(temporary, JSON.stringify({ token: incoming }), { mode: 0o600, flag: 'wx' });
      await rename(temporary, configFile);
      token = incoming;
    },
    async search(item, input) {
      const suggestion = filmSuggestion(item);
      const title = text(input.get('q'), 160) || suggestion.title;
      const year = input.has('ano') ? input.get('ano') : suggestion.year;
      const params = { query: title, include_adult: 'false' };
      if (yearFormat.test(year)) params[item.series ? 'first_air_date_year' : 'year'] = year;
      const payload = await get(item.series ? 'search/tv' : 'search/movie', params);
      return (payload.results || []).filter((entry) => Number.isSafeInteger(entry.id) && !entry.adult).slice(0, 12).map((entry) => ({
        id: entry.id, title: text(entry.title || entry.name, 160), year: yearOf(entry.release_date || entry.first_air_date),
        originalTitle: text(entry.original_title || entry.original_name, 160),
        poster: validImage(entry.poster_path) ? entry.poster_path : undefined,
      }));
    },
    async details(item, id) {
      const type = item.series ? 'tv' : 'movie';
      const endpoint = type + '/' + id;
      const query = { append_to_response: 'credits,images', include_image_language: 'pt,en,null' };
      const details = await get(endpoint, query);
      if (details.adult) throw failure(404, 'O TMDB não encontrou esta ficha.');
      const suggestion = filmSuggestion(item);
      let episode;
      if (suggestion.episode) {
        const { season, number } = suggestion.episode;
        try { episode = await get(endpoint + '/season/' + season + '/episode/' + number); }
        catch (error) { if (error.status !== 404) throw error; }
      }
      const name = text(details.title || details.name, 160);
      const description = text(episode?.overview || details.overview, 5000);
      const hasEpisode = Boolean(episode);
      const label = hasEpisode ? 'T' + suggestion.episode.season + ' · E' + suggestion.episode.number : '';
      const primary = validImage(details.poster_path) ? details.poster_path : '';
      const additional = (details.images?.posters || []).map((entry) => entry.file_path).filter(validImage);
      return {
        title: hasEpisode ? (episode.name ? label + ' · ' + episode.name : label) : name,
        year: yearOf(episode?.air_date || details.release_date || details.first_air_date),
        description, genres: (details.genres || []).map((entry) => text(entry.name, 48)).filter(Boolean).slice(0, 8),
        cast: (details.credits?.cast || []).map((entry) => text(entry.name, 70)).filter(Boolean).slice(0, 8),
        seriesTitle: item.series ? name : '',
        poster: primary, posters: [...new Set([primary, ...additional].filter(Boolean))].slice(0, 12),
        tmdbId: id, tmdbType: type,
      };
    },
  };
}

export function cleanFicha(body, previous = {}) {
  const readList = (value, limit) => Array.isArray(value) ? value.map((entry) => text(entry, limit)).filter(Boolean).slice(0, 8) : [];
  const year = text(body.year, 4);
  return {
    title: text(body.title, 160), year: yearFormat.test(year) ? year : '',
    description: text(body.description, 5000), genres: readList(body.genres, 48), cast: readList(body.cast, 70),
    seriesTitle: previous.seriesTitle || '', poster: validImage(body.poster) && previous.posters?.includes(body.poster) ? body.poster : '',
    posters: previous.posters || [], tmdbId: previous.tmdbId, tmdbType: previous.tmdbType,
  };
}

import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const segmentSeconds = 4;
const ladder = [
  { height: 240, video: 240, audio: 64 },
  { height: 360, video: 480, audio: 80 },
  { height: 480, video: 850, audio: 96 },
  { height: 720, video: 1700, audio: 128 },
];
const ffOptions = { windowsHide: true, timeout: 45_000, maxBuffer: 512 * 1024 };
const problem = (status, message) => Object.assign(new Error(message), { status });
const timestamp = (value) => value.toFixed(6);
const maxCacheBytes = 4 * 1024 ** 3;
const noOlderThan = 20 * 60 * 1000;
const segmentFile = /^[a-f0-9]{24}-\d{2,4}-\d+\.ts$/;

export function createQualityService({ ffmpeg, ffprobe, cache, gpu }) {
  const metadata = new Map();
  const outstanding = new Map();
  const queue = [];
  let workers = 0;
  let lastTrim = 0;
  let encoder = gpu ? 'h264_nvenc' : 'libx264';

  function schedule(action) {
    if (queue.length >= 35) throw problem(503, 'O PC está preparando outros trechos. Tente novamente.');
    return new Promise((resolve, reject) => {
      queue.push({ action, resolve, reject });
      drain();
    });
  }

  function drain() {
    while (workers < 2 && queue.length) {
      const entry = queue.shift();
      workers++;
      entry.action().then(entry.resolve, entry.reject).finally(() => {
        workers--;
        drain();
      });
    }
  }

  async function analyze(file) {
    let data;
    try {
      const { stdout } = await run(ffprobe, ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-show_format', '-show_streams', '-of', 'json', file], {
        ...ffOptions, timeout: 20_000,
      });
      data = JSON.parse(stdout);
    } catch {
      throw problem(503, 'Qualidade adaptativa indisponível para este arquivo.');
    }
    const video = data.streams?.find((stream) => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
    const audio = data.streams?.find((stream) => stream.codec_type === 'audio' && stream.disposition?.default) ||
      data.streams?.find((stream) => stream.codec_type === 'audio');
    const duration = Number(video?.duration) || Number(data.format?.duration);
    if (!video?.width || !video.height || !Number.isFinite(duration) || duration <= 0 || duration > 72 * 3600) {
      throw problem(422, 'O arquivo não tem uma duração ou resolução compatível.');
    }
    const rotation = Number(video.side_data_list?.find((entry) => Number.isFinite(entry.rotation))?.rotation || video.tags?.rotate || 0);
    const swapped = Math.abs(rotation % 180) === 90;
    const [sw, sh] = (video.sample_aspect_ratio || '1:1').split(':').map(Number);
    const aspect = video.width * (sw > 0 && sh > 0 ? sw / sh : 1) / video.height;
    const [fpsNumerator, fpsDenominator] = (video.avg_frame_rate || '30/1').split('/').map(Number);
    const fps = Math.min(30, Math.max(1, Math.round(fpsNumerator / fpsDenominator) || 30));
    const aspectRatio = swapped ? 1 / aspect : aspect;
    const sourceHeight = swapped ? video.width : video.height;
    const available = ladder.filter((profile) => profile.height <= sourceHeight);
    if (available.length === 0 && sourceHeight >= 16) available.push({ ...ladder[0], height: sourceHeight - (sourceHeight % 2) });
    const variants = available.map((profile) => ({
      ...profile,
      width: Math.max(2, Math.round(profile.height * aspectRatio / 2) * 2),
    })).filter((profile) => profile.height >= 2 && profile.width <= 1920);
    if (!variants.length) throw problem(422, 'O formato de tela deste vídeo não é compatível com a qualidade adaptativa.');
    return { duration, fps, video: video.index, audio: audio?.index, variants, count: Math.ceil(duration / segmentSeconds) };
  }

  async function inspect(item) {
    const key = createHash('sha256').update('sala-hls2:' + item.id + ':' + item.size + ':' + item.added).digest('hex').slice(0, 24);
    if (!metadata.has(key)) {
      if (metadata.size >= 96) metadata.delete(metadata.keys().next().value);
      metadata.set(key, analyze(item.file).catch((error) => {
        metadata.delete(key);
        throw error;
      }));
    }
    return { key, ...await metadata.get(key) };
  }

  function choose(media, value) {
    const profile = media.variants.find((candidate) => candidate.height === Number(value));
    if (!profile) throw problem(404, 'Resolução indisponível.');
    return profile;
  }

  function master(media) {
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-INDEPENDENT-SEGMENTS'];
    for (const profile of media.variants) {
      const bandwidth = Math.ceil((profile.video + (media.audio === undefined ? 0 : profile.audio)) * 1.48) * 1000;
      lines.push('#EXT-X-STREAM-INF:BANDWIDTH=' + bandwidth + ',RESOLUTION=' + profile.width + 'x' + profile.height + ',FRAME-RATE=' + media.fps.toFixed(3),
        profile.height + '.m3u8');
    }
    return lines.join('\n') + '\n';
  }

  function variant(media, quality) {
    choose(media, quality);
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:' + segmentSeconds,
      '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-INDEPENDENT-SEGMENTS'];
    for (let index = 0; index < media.count; index++) {
      const duration = Math.min(segmentSeconds, media.duration - index * segmentSeconds);
      lines.push('#EXTINF:' + timestamp(duration) + ',', quality + '/' + index + '.ts');
    }
    return [...lines, '#EXT-X-ENDLIST', ''].join('\n');
  }

  async function trimCache() {
    const now = Date.now();
    if (now - lastTrim < 60_000) return;
    lastTrim = now;
    const files = (await readdir(cache)).filter((name) => segmentFile.test(name));
    const inventory = [];
    let total = 0;
    for (const name of files) {
      const file = join(cache, name);
      const entry = await stat(file).catch(() => undefined);
      if (!entry?.isFile()) continue;
      inventory.push({ file, size: entry.size, touched: entry.mtimeMs });
      total += entry.size;
    }
    if (total <= maxCacheBytes) return;
    inventory.sort((a, b) => a.touched - b.touched);
    for (const entry of inventory) {
      if (total <= maxCacheBytes || now - entry.touched < noOlderThan) return;
      try {
        await rm(entry.file);
        total -= entry.size;
      } catch {}
    }
  }

  async function encode(item, media, profile, index, output) {
    const from = index * segmentSeconds;
    const length = Math.min(segmentSeconds, media.duration - from);
    const temp = output + '.' + randomUUID() + '.tmp';
    const input = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-threads', '2',
      '-filter_threads', '2', '-protocol_whitelist', 'file,pipe', '-ss', timestamp(from), '-i', item.file,
      '-t', timestamp(length), '-map', '0:' + media.video];
    if (media.audio !== undefined) input.push('-map', '0:' + media.audio, '-c:a', 'aac', '-b:a', profile.audio + 'k', '-ar', '48000', '-ac', '2');
    const filter = 'scale=' + profile.width + ':' + profile.height + ':flags=fast_bilinear,setsar=1,fps=' + media.fps;
    const bitrate = profile.video + 'k';
    const outputOptions = ['-profile:v', 'main', '-pix_fmt', 'yuv420p', '-bf', '0', '-g', String(media.fps * segmentSeconds),
      '-b:v', bitrate, '-maxrate', bitrate, '-bufsize', (profile.video * 2) + 'k', '-sn', '-dn',
      '-output_ts_offset', timestamp(from + 2), '-avoid_negative_ts', 'disabled', '-mpegts_copyts', '1',
      '-muxpreload', '0', '-muxdelay', '0', '-mpegts_flags', '+resend_headers', '-f', 'mpegts', temp];
    const transcode = (codec) => run(ffmpeg, [
      ...input, '-vf', filter, '-c:v', codec, ...(codec === 'h264_nvenc' ?
        ['-preset', 'p2', '-tune', 'll', '-rc', 'vbr'] : ['-preset', 'veryfast', '-threads:v', '3', '-sc_threshold', '0']),
      ...outputOptions,
    ], ffOptions);
    try {
      await mkdir(cache, { recursive: true });
      const selectedEncoder = encoder;
      try { await transcode(selectedEncoder); }
      catch (error) {
        if (selectedEncoder !== 'h264_nvenc') throw error;
        encoder = 'libx264';
        await rm(temp, { force: true });
        await transcode(encoder);
      }
      const outputInfo = await stat(temp);
      if (!outputInfo.size) throw new Error('O trecho saiu vazio.');
      await rename(temp, output);
      trimCache().catch(() => {});
    } catch {
      throw problem(503, 'O PC não conseguiu preparar este trecho. Tente uma resolução mais baixa.');
    } finally {
      await rm(temp, { force: true }).catch(() => {});
    }
  }

  async function segment(item, media, quality, index) {
    const profile = choose(media, quality);
    if (!Number.isSafeInteger(index) || index < 0 || index >= media.count) throw problem(404, 'Trecho indisponível.');
    const output = join(cache, media.key + '-' + profile.height + '-' + index + '.ts');
    const cached = await stat(output).catch(() => undefined);
    if (cached?.isFile() && cached.size) return output;
    if (!outstanding.has(output)) {
      const job = schedule(() => encode(item, media, profile, index, output)).finally(() => outstanding.delete(output));
      outstanding.set(output, job);
    }
    await outstanding.get(output);
    return output;
  }

  return { inspect, master, variant, segment };
}

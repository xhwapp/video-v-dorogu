// Получение прямых ссылок на потоки. Единственное место, которое ломается, когда YouTube что-то меняет.

export const CLIENT_UA = 'com.google.ios.youtube/0.1 (RealityDevice14,1; U; CPU visionOS 1_3 like Mac OS X)';
const CLIENT = {
  clientName: 'VISIONOS', clientVersion: '0.1', deviceMake: 'Apple', deviceModel: 'RealityDevice14,1',
  osName: 'visionOS', osVersion: '1.3.21O771', hl: 'en',
};

export function videoIdFromUrl(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const host = u.hostname.replace(/^(www|m|music)\./, '');
  let id = null;
  if (host === 'youtu.be') id = u.pathname.slice(1);
  else if (host === 'youtube.com') id = u.searchParams.get('v') ?? u.pathname.match(/^\/(?:shorts|live|embed)\/([^/]+)/)?.[1];
  return /^[\w-]{11}$/.test(id ?? '') ? id : null;
}

export async function getVideo(id, headers = {}) {
  const page = await (await fetch(`https://www.youtube.com/watch?v=${id}`, { credentials: 'omit', headers })).text();
  const visitorData = page.match(/"VISITOR_DATA":"([^"]+)"/)?.[1];
  if (!visitorData) throw new Error('YouTube не отдал страницу видео. Попробуйте ещё раз.');
  const response = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
    method: 'POST',
    credentials: 'omit',
    headers: {
      ...headers,
      'content-type': 'application/json',
      'x-youtube-client-name': '101',
      'x-youtube-client-version': CLIENT.clientVersion,
      'x-goog-visitor-id': visitorData,
    },
    body: JSON.stringify({ videoId: id, contentCheckOk: true, racyCheckOk: true, context: { client: { ...CLIENT, visitorData } } }),
  });
  if (!response.ok) throw new Error(`YouTube ответил ошибкой ${response.status}`);
  const data = await response.json();
  if (data.playabilityStatus?.status !== 'OK') {
    throw new Error(`YouTube не отдаёт это видео: ${data.playabilityStatus?.reason ?? 'причина не указана'}`);
  }
  if (data.videoDetails.isLive) throw new Error('Это прямой эфир. Дождитесь, пока он закончится.');
  return { title: data.videoDetails.title, formats: data.streamingData?.adaptiveFormats ?? [] };
}

// Берём только H.264 и AAC: их без перекодирования играют iPhone, Android и любой компьютер.
export function pickStreams(formats, quality) {
  const usable = formats.filter((f) => f.url && f.contentLength);
  const audios = usable.filter((f) => f.mimeType.startsWith('audio/mp4'));
  const original = audios.filter((f) => /original/i.test(f.audioTrack?.displayName ?? ''));
  const preferred = original.length ? original : audios.filter((f) => f.audioTrack?.audioIsDefault ?? true);
  const audio = preferred.sort((a, b) => b.bitrate - a.bitrate)[0];
  if (!audio) throw new Error('Не нашёл звуковую дорожку.');
  if (quality === 'audio') return [audio];

  const videos = usable.filter((f) => f.mimeType.startsWith('video/mp4; codecs="avc1'));
  // У вертикальных видео «1080p» это ширина, поэтому сравниваем по меньшей стороне.
  const side = (f) => Math.min(f.width, f.height);
  videos.sort((a, b) => side(b) - side(a) || b.bitrate - a.bitrate);
  const video = videos.find((f) => side(f) <= Number(quality)) ?? videos.at(-1);
  if (!video) throw new Error('Не нашёл видеодорожку в MP4.');
  return [video, audio];
}

const CHUNK = 8 << 20;

export async function downloadStream(format, onBytes, headers = {}) {
  const size = Number(format.contentLength);
  const parts = new Array(Math.ceil(size / CHUNK));
  let next = 0;
  async function worker() {
    while (next < parts.length) {
      const i = next++;
      const start = i * CHUNK;
      const end = Math.min(start + CHUNK, size) - 1;
      for (let attempt = 1; ; attempt++) {
        try {
          const response = await fetch(format.url, { credentials: 'omit', headers: { ...headers, range: `bytes=${start}-${end}` } });
          if (response.status !== 206) throw new Error(`сервер ответил ${response.status}`);
          const blob = await response.blob();
          if (blob.size !== end - start + 1) throw new Error('кусок пришёл не целиком');
          parts[i] = blob;
          onBytes(blob.size);
          break;
        } catch (error) {
          if (attempt === 4) throw new Error(`Не удалось скачать: ${error.message}`);
          await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
        }
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  return new Blob(parts);
}

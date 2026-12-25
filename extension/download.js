import { CLIENT_UA, downloadStream, getVideo, pickStreams, videoIdFromUrl } from './youtube.js';
import { mux } from './mp4.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const quality = params.get('q');

// Расширение не может само задать User-Agent, а с браузерным YouTube отвечает 403.
// Правило действует только на запросы этой вкладки.
async function actAsApp() {
  const { id: tabId } = await chrome.tabs.getCurrent();
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [tabId],
    addRules: [{
      id: tabId,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'user-agent', operation: 'set', value: CLIENT_UA },
          { header: 'origin', operation: 'remove' },
          { header: 'referer', operation: 'remove' },
        ],
      },
      condition: { tabIds: [tabId], requestDomains: ['youtube.com', 'googlevideo.com'], resourceTypes: ['xmlhttprequest'] },
    }],
  });
}

const fileName = (title, extension) =>
  `${title.replace(/[\\/:*?"<>|~\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').replace(/^[ .]+|[ .]+$/g, '').slice(0, 100) || 'video'}.${extension}`;

async function run() {
  const id = videoIdFromUrl(`https://youtu.be/${params.get('v')}`);
  if (!id) throw new Error('Неверная ссылка на видео.');
  await actAsApp();
  // Изредка YouTube отвечает ошибкой на первый запрос, со второго раза проходит.
  const video = await getVideo(id).catch(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return getVideo(id);
  });
  $('title').textContent = video.title;
  const streams = pickStreams(video.formats, quality);
  const total = streams.reduce((sum, s) => sum + Number(s.contentLength), 0);

  let done = 0;
  const onBytes = (bytes) => {
    done += bytes;
    $('progress').value = done / total;
    $('status').textContent = `Скачано ${Math.round(done / 1e6)} из ${Math.round(total / 1e6)} МБ. Не закрывайте эту вкладку.`;
  };
  const blobs = [];
  for (const stream of streams) blobs.push(await downloadStream(stream, onBytes));

  $('status').textContent = 'Склеиваю картинку и звук…';
  const audioOnly = quality === 'audio';
  const file = await mux(blobs, audioOnly ? 'audio/mp4' : 'video/mp4');
  const downloadId = await chrome.downloads.download({
    url: URL.createObjectURL(file),
    filename: fileName(video.title, audioOnly ? 'm4a' : 'mp4'),
  });

  // Вкладку нельзя закрывать, пока браузер не дописал файл на диск.
  await new Promise((resolve, reject) => {
    const check = async () => {
      const [item] = await chrome.downloads.search({ id: downloadId });
      if (item?.state === 'complete') resolve();
      else if (!item || item.state === 'interrupted') reject(new Error('Браузер не смог сохранить файл.'));
      else setTimeout(check, 500);
    };
    check();
  });

  $('status').textContent = 'Готово. Файл лежит в «Загрузках».';
  $('show').onclick = () => chrome.downloads.show(downloadId);
  $('show').hidden = false;
  $('hint').hidden = false;
}

run().catch((error) => {
  $('progress').hidden = true;
  $('status').textContent = error.message;
});

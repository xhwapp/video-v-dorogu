import { videoIdFromUrl } from './youtube.js';

const $ = (id) => document.getElementById(id);
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const id = videoIdFromUrl(tab?.url ?? '');

$('empty').hidden = !!id;
$('video').hidden = !id;
if (id) {
  $('preview').src = `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
  $('title').textContent = tab.title.replace(/^\(\d+\)\s*/, '').replace(/ - YouTube$/, '');
  $('download').onclick = async () => {
    await chrome.tabs.create({ url: `download.html?v=${id}&q=${$('quality').value}` });
    window.close();
  };
}

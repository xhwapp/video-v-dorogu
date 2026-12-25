// node test/test.mjs          — склейка на файлах, сгенерированных ffmpeg (без сети)
// node test/test.mjs <ссылка> — то же на настоящем видео с YouTube, на диск ничего не пишется
import assert from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mux } from '../extension/mp4.js';
import { CLIENT_UA, downloadStream, getVideo, pickStreams, videoIdFromUrl } from '../extension/youtube.js';

for (const url of ['https://www.youtube.com/watch?v=jNQXAC9IVRw&t=1', 'https://youtu.be/jNQXAC9IVRw', 'https://youtube.com/shorts/jNQXAC9IVRw']) {
  assert.equal(videoIdFromUrl(url), 'jNQXAC9IVRw');
}
assert.equal(videoIdFromUrl('https://evil.example/watch?v=jNQXAC9IVRw'), null);

// Полностью декодируем результат: любая ошибка в таблицах кадров всплывёт здесь.
async function verify(file, streams) {
  const input = Buffer.from(await file.arrayBuffer());
  const decode = spawnSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-f', 'null', '-'], { input, maxBuffer: 1 << 26 });
  assert.equal(decode.status, 0, String(decode.stderr));
  assert.equal(String(decode.stderr), '');
  const probe = spawnSync('ffprobe', ['-v', 'error', '-count_packets', '-show_entries', 'stream=codec_name,nb_read_packets,duration', '-of', 'json', 'pipe:0'], { input });
  const found = JSON.parse(probe.stdout).streams;
  assert.equal(found.length, streams);
  console.log(found);
  return found;
}

const url = process.argv[2];
if (url) {
  const headers = { 'user-agent': CLIENT_UA };
  const video = await getVideo(videoIdFromUrl(url), headers);
  const streams = pickStreams(video.formats, '720');
  const blobs = [];
  for (const stream of streams) blobs.push(await downloadStream(stream, () => {}, headers));
  await verify(await mux(blobs), 2);
  console.log('OK:', video.title);
} else {
  const dir = mkdtempSync(join(tmpdir(), 'mux-'));
  const fragmented = ['-movflags', '+frag_keyframe+empty_moov+default_base_moof'];
  const source = (name, args) => {
    execFileSync('ffmpeg', ['-v', 'error', ...args, ...fragmented, join(dir, name)]);
    return new Blob([readFileSync(join(dir, name))]);
  };
  const video = source('v.mp4', ['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30:duration=6', '-c:v', 'libx264', '-bf', '2', '-g', '30', '-pix_fmt', 'yuv420p']);
  const audio = source('a.mp4', ['-f', 'lavfi', '-i', 'sine=duration=6', '-c:a', 'aac']);
  const [v, a] = await verify(await mux([video, audio]), 2);
  assert.equal(v.nb_read_packets, '180');
  assert.equal(v.codec_name, 'h264');
  assert.equal(a.codec_name, 'aac');
  assert.ok(Math.abs(v.duration - 6) < 0.1 && Math.abs(a.duration - 6) < 0.1);
  await verify(await mux([audio], 'audio/mp4'), 1);
  console.log('OK');
}

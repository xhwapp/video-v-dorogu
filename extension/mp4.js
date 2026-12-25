// Склейка фрагментированных MP4 (DASH) в один обычный MP4 без перекодирования.
// В память читаются только заголовки, сами кадры остаются кусками исходных Blob.

const read = async (blob, start, end) => new DataView(await blob.slice(start, end).arrayBuffer());
const type4 = (view, at) => String.fromCharCode(...new Uint8Array(view.buffer, view.byteOffset + at, 4));

// Дочерние боксы внутри буфера.
function boxes(view) {
  const list = [];
  for (let at = 0; at + 8 <= view.byteLength; ) {
    const size = view.getUint32(at);
    if (size < 8) break;
    list.push({
      type: type4(view, at + 4),
      raw: new Uint8Array(view.buffer, view.byteOffset + at, size),
      body: new DataView(view.buffer, view.byteOffset + at + 8, size - 8),
    });
    at += size;
  }
  return list;
}
const child = (view, type) => boxes(view).find((b) => b.type === type);
const path = (view, ...types) => types.reduce((box, type) => box && child(box.body, type), { body: view });

async function parse(blob) {
  let moov;
  const moofs = [];
  for (let at = 0; at + 8 <= blob.size; ) {
    const head = await read(blob, at, at + 16);
    let size = head.getUint32(0);
    if (size === 1) size = Number(head.getBigUint64(8));
    if (size < 8) throw new Error('Повреждённый MP4');
    const type = type4(head, 4);
    if (type === 'moov') moov = await read(blob, at + 8, at + size);
    if (type === 'moof') moofs.push({ offset: at, view: await read(blob, at + 8, at + size) });
    at += size;
  }
  if (!moov || !moofs.length) throw new Error('Неожиданный формат файла от YouTube');

  const trex = path(moov, 'mvex', 'trex').body;
  const defaults = { duration: trex.getUint32(12), size: trex.getUint32(16), flags: trex.getUint32(20) };
  const samples = [];
  const chunks = [];
  let time = 0;

  for (const moof of moofs) {
    for (const traf of boxes(moof.view).filter((b) => b.type === 'traf')) {
      const tfhd = child(traf.body, 'tfhd').body;
      const tfhdFlags = tfhd.getUint32(0) & 0xffffff;
      let at = 8;
      let base = moof.offset;
      const def = { ...defaults };
      if (tfhdFlags & 0x1) { base = Number(tfhd.getBigUint64(at)); at += 8; }
      if (tfhdFlags & 0x2) at += 4;
      if (tfhdFlags & 0x8) { def.duration = tfhd.getUint32(at); at += 4; }
      if (tfhdFlags & 0x10) { def.size = tfhd.getUint32(at); at += 4; }
      if (tfhdFlags & 0x20) def.flags = tfhd.getUint32(at);

      let position = base;
      for (const { body: trun } of boxes(traf.body).filter((b) => b.type === 'trun')) {
        const flags = trun.getUint32(0) & 0xffffff;
        const count = trun.getUint32(4);
        let p = 8;
        const u32 = () => { p += 4; return trun.getUint32(p - 4); };
        if (flags & 0x1) position = base + (u32() | 0);
        const firstFlags = flags & 0x4 ? u32() : null;
        const chunk = { start: position, size: 0, count, time };
        for (let i = 0; i < count; i++) {
          const duration = flags & 0x100 ? u32() : def.duration;
          const size = flags & 0x200 ? u32() : def.size;
          const sampleFlags = flags & 0x400 ? u32() : (i === 0 && firstFlags !== null ? firstFlags : def.flags);
          const shift = flags & 0x800 ? u32() | 0 : 0;
          samples.push({ duration, size, shift, sync: !(sampleFlags & 0x10000) });
          chunk.size += size;
          time += duration;
        }
        position += chunk.size;
        chunks.push(chunk);
      }
    }
  }
  const mdhd = path(moov, 'trak', 'mdia', 'mdhd').body;
  const timescale = mdhd.getUint32(mdhd.getUint8(0) ? 20 : 12);
  return { blob, moov, samples, chunks, timescale, duration: time };
}

function box(type, ...parts) {
  const size = 8 + parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(size);
  new DataView(out.buffer).setUint32(0, size);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let at = 8;
  for (const part of parts) { out.set(part, at); at += part.byteLength; }
  return out;
}

function u32s(...values) {
  const out = new Uint8Array(values.length * 4);
  const view = new DataView(out.buffer);
  values.forEach((value, i) => view.setUint32(i * 4, value >>> 0));
  return out;
}

// Таблица «версия/флаги, число записей, записи».
const table = (type, rows, version = 0) => box(type, u32s(version << 24, rows.length), u32s(...rows.flat()));

function runs(values) {
  const out = [];
  for (const value of values) {
    if (out.length && out.at(-1)[1] === value) out.at(-1)[0]++;
    else out.push([1, value]);
  }
  return out;
}

// Копия бокса с заменённым полем. offsets: [для версии 0, для версии 1].
function patch(source, offsets, value, wide = false) {
  const copy = source.raw.slice();
  const view = new DataView(copy.buffer);
  const version = view.getUint8(8);
  const at = 8 + offsets[version];
  if (wide && version) view.setBigUint64(at, BigInt(value));
  else view.setUint32(at, value);
  return copy;
}

function trak(track, id, movieTimescale) {
  const source = path(track.moov, 'trak');
  const movieDuration = Math.round((track.duration / track.timescale) * movieTimescale);
  const tkhd = child(source.body, 'tkhd');
  let header = patch(tkhd, [12, 20], id);
  header = patch({ raw: header }, [20, 28], movieDuration, true);

  const mdia = child(source.body, 'mdia');
  const minf = child(mdia.body, 'minf');
  const stsd = path(minf.body, 'stbl', 'stsd');
  const { samples, chunks } = track;

  const stbl = [
    stsd.raw,
    table('stts', runs(samples.map((s) => s.duration))),
    table('stsc', chunks.map((c, i) => [i + 1, c.count, 1])),
    box('stsz', u32s(0, 0, samples.length), u32Array(samples.map((s) => s.size))),
    box('co64', u32s(0, chunks.length), u32Array(chunks.flatMap((c) => [Math.floor(c.offset / 2 ** 32), c.offset % 2 ** 32]))),
  ];
  if (samples.some((s) => s.shift)) stbl.push(table('ctts', runs(samples.map((s) => s.shift)), 1));
  if (samples.some((s) => !s.sync)) {
    const sync = samples.flatMap((s, i) => (s.sync ? [i + 1] : []));
    stbl.push(box('stss', u32s(0, sync.length), u32Array(sync)));
  }

  const newMinf = box('minf', ...boxes(minf.body).filter((b) => b.type !== 'stbl').map((b) => b.raw), box('stbl', ...stbl));
  const newMdia = box('mdia', ...boxes(mdia.body).map((b) => {
    if (b.type === 'mdhd') return patch(b, [16, 24], track.duration, true);
    return b.type === 'minf' ? newMinf : b.raw;
  }));

  // edts сохраняем: в нём сдвиг начала, без него звук и картинка разъезжаются.
  const edts = child(source.body, 'edts');
  const elst = edts && child(edts.body, 'elst');
  const newEdts = elst && elst.body.getUint32(4) === 1 ? [box('edts', patch(elst, [8, 8], movieDuration, true))] : [];
  return box('trak', header, ...newEdts, newMdia);
}

// Как u32s, но без распаковки массива в аргументы: у часового видео сотни тысяч кадров.
function u32Array(values) {
  const out = new Uint8Array(values.length * 4);
  const view = new DataView(out.buffer);
  for (let i = 0; i < values.length; i++) view.setUint32(i * 4, values[i] >>> 0);
  return out;
}

export async function mux(blobs, type = 'video/mp4') {
  const tracks = await Promise.all(blobs.map(parse));
  const ordered = tracks
    .flatMap((track) => track.chunks.map((chunk) => ({ chunk, track })))
    .sort((a, b) => a.chunk.time / a.track.timescale - b.chunk.time / b.track.timescale);

  const mvhd = child(tracks[0].moov, 'mvhd');
  const movieTimescale = mvhd.body.getUint32(mvhd.body.getUint8(0) ? 20 : 12);
  const duration = Math.round(Math.max(...tracks.map((t) => t.duration / t.timescale)) * movieTimescale);
  let header = patch(mvhd, [16, 24], duration, true);
  new DataView(header.buffer).setUint32(header.length - 4, tracks.length + 1); // next_track_ID

  const ftyp = box('ftyp', new TextEncoder().encode('isom'), u32s(512), new TextEncoder().encode('isomiso2avc1mp41'));
  const dataSize = ordered.reduce((sum, { chunk }) => sum + chunk.size, 0);
  const mdatHead = new Uint8Array(16);
  const mdatView = new DataView(mdatHead.buffer);
  mdatView.setUint32(0, 1);
  mdatHead.set(new TextEncoder().encode('mdat'), 4);
  mdatView.setBigUint64(8, BigInt(dataSize + 16));

  // Размер moov не зависит от значений смещений, поэтому строим дважды.
  const moov = () => box('moov', header, ...tracks.map((track, i) => trak(track, i + 1, movieTimescale)));
  const place = (from) => ordered.forEach(({ chunk }) => { chunk.offset = from; from += chunk.size; });
  place(0);
  place(ftyp.length + moov().length + mdatHead.length);

  const data = ordered.map(({ chunk, track }) => track.blob.slice(chunk.start, chunk.start + chunk.size));
  return new Blob([ftyp, moov(), mdatHead, ...data], { type });
}

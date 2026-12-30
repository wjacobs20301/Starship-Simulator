// The starter terrain: the 40 km round the pads, and the launch site, the production site and the
// road between them from the air, for working on the game without the full ~10 GB. The same files in
// the same places as the full build (build-tiles.ts), only fewer, so the game needs no telling:
//
//   npm run terrain:starter
//
// Everything is read from open storage, no accounts or keys, and only the parts of each file that
// are needed (they're made to be read so). Imagery: NOAA's January 2026 survey (0.5 m a pixel here)
// where it was flown, Sentinel-2 (10 m) round it. Heights: USGS 3DEP (10 m near the pads, 20 m
// beyond), Copernicus (30 m) in Mexico. Against the full build: no 0.6 m imagery away from Starbase,
// no 3 m lidar, nothing past 20 km, and no OpenStreetMap buildings unless you have their file.
//
// It won't replace a full build: --force to do so all the same.

import { existsSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { fromUrl } from 'geotiff';
import sharp from 'sharp';
import { type Bitset, OUT, WATER_LEVEL, bakeWater, bitIndex, buildDem, buildFacilities, newBits, setBit, siteHeightFrom, swapIn, write, writeIndex } from './build-tiles';
import { type Bounds, CENTER, MIN_ZOOM, OUT as LIVE, ROOT, S2_ZOOM, SRC, tileRange, tileXToLon, tileYToLat } from './config';
import { NOAA_BASE, noaaCells } from './noaa-cells';

const M_LAT = 110_800;
const M_LON = 111_320 * Math.cos((CENTER.lat * Math.PI) / 180);
const box = (halfM: number): Bounds => ({ south: CENTER.lat - halfM / M_LAT, north: CENTER.lat + halfM / M_LAT, west: CENTER.lon - halfM / M_LON, east: CENTER.lon + halfM / M_LON });
/** How far it goes, and how far the finer heights do. */
const AREA = box(20_000);
const NEAR = box(5_000);
/** The area runs out into the globe's own picture, and its heights down to the sea, over this much, m. */
const FADE_M = 3000;
/** The survey fades into the satellite's picture at its edges over this much, m. */
const FEATHER_M = 120;
/** The finest imagery: ~0.54 m a pixel. */
const TOP = 18;
const T = 256;
/** A cloudless day two weeks before the survey. */
const S2_SCENE = 'https://sentinel-cogs.s3.us-west-2.amazonaws.com/sentinel-s2-l2a-cogs/14/R/PP/2026/1/S2A_14RPP_20260102_0_L2A/TCI.tif';
const usgs = (id: string) => `https://prd-tnm.s3.amazonaws.com/StagedProducts/Elevation/13/TIFF/current/${id}/USGS_13_${id}.tif`;
const COPERNICUS = 'https://copernicus-dem-30m.s3.amazonaws.com/Copernicus_DSM_COG_10_N25_00_W098_00_DEM/Copernicus_DSM_COG_10_N25_00_W098_00_DEM.tif';
const COPERNICUS_N = COPERNICUS.replaceAll('N25_00', 'N26_00');

const smooth = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
/** How far inside a box, m. */
const inside = (b: Bounds, lat: number, lon: number) => Math.min((lat - b.south) * M_LAT, (b.north - lat) * M_LAT, (lon - b.west) * M_LON, (b.east - lon) * M_LON);

// --- Reading the part that's wanted of a file far away -----------------------------------------

/** Part of a picture or a height grid: pixel (i, j)'s centre at x0 + i dx, y0 - j dy (degrees, or metres in the satellite's own grid). */
interface Raster { x0: number; y0: number; dx: number; dy: number; w: number; h: number; n: number; data: ArrayLike<number> }

/** The part of a file inside x0..x1, y0..y1 (its own coordinates), at its overview `level` (0: full size). */
async function readPart(url: string, level: number, x0: number, x1: number, y0: number, y1: number): Promise<Raster | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      const tiff = await fromUrl(url);
      const [west, south, east, north] = (await tiff.getImage(0)).getBoundingBox();
      const img = await tiff.getImage(level);
      const [W, H] = [img.getWidth(), img.getHeight()];
      const [dx, dy] = [(east - west) / W, (north - south) / H];
      const clamp = (v: number, hi: number) => Math.min(hi, Math.max(0, v));
      const window = [clamp(Math.floor((x0 - west) / dx), W), clamp(Math.floor((north - y1) / dy), H), clamp(Math.ceil((x1 - west) / dx), W), clamp(Math.ceil((north - y0) / dy), H)];
      const [w, h] = [window[2] - window[0], window[3] - window[1]];
      if (w < 2 || h < 2) return null;
      const data = (await img.readRasters({ window, interleave: true })) as unknown as ArrayLike<number>;
      return { x0: west + (window[0] + 0.5) * dx, y0: north - (window[1] + 0.5) * dy, dx, dy, w, h, n: img.getSamplesPerPixel(), data };
    } catch (err) {
      if (attempt === 4) throw new Error(`${url} would not load`, { cause: err });
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
}

/** A raster at a point (bilinear) into out; false outside it. */
function at(r: Raster | null, x: number, y: number, out: number[]): boolean {
  if (!r) return false;
  const fx = (x - r.x0) / r.dx;
  const fy = (r.y0 - y) / r.dy;
  if (fx < -0.5 || fy < -0.5 || fx > r.w - 0.5 || fy > r.h - 0.5) return false;
  const i = Math.max(0, Math.min(r.w - 2, Math.floor(fx)));
  const j = Math.max(0, Math.min(r.h - 2, Math.floor(fy)));
  const u = Math.max(0, Math.min(1, fx - i));
  const v = Math.max(0, Math.min(1, fy - j));
  const k = (j * r.w + i) * r.n;
  const row = r.w * r.n;
  for (let c = 0; c < r.n; c++) out[c] = (r.data[k + c] * (1 - u) + r.data[k + r.n + c] * u) * (1 - v) + (r.data[k + row + c] * (1 - u) + r.data[k + row + r.n + c] * u) * v;
  return true;
}

/** Longitude, latitude (deg) -> UTM zone 14 north, m: the satellite's grid. */
function utm14(lat: number, lon: number): [number, number] {
  const [a, f, k0] = [6378137, 1 / 298.257223563, 0.9996];
  const e2 = f * (2 - f);
  const ep2 = e2 / (1 - e2);
  const p = (lat * Math.PI) / 180;
  const N = a / Math.sqrt(1 - e2 * Math.sin(p) ** 2);
  const t = Math.tan(p) ** 2;
  const c = ep2 * Math.cos(p) ** 2;
  const A = (((lon + 99) * Math.PI) / 180) * Math.cos(p);
  const M = a * ((1 - e2 / 4 - (3 * e2 ** 2) / 64 - (5 * e2 ** 3) / 256) * p - ((3 * e2) / 8 + (3 * e2 ** 2) / 32 + (45 * e2 ** 3) / 1024) * Math.sin(2 * p) + ((15 * e2 ** 2) / 256 + (45 * e2 ** 3) / 1024) * Math.sin(4 * p) - ((35 * e2 ** 3) / 3072) * Math.sin(6 * p));
  return [
    500000 + k0 * N * (A + ((1 - t + c) * A ** 3) / 6 + ((5 - 18 * t + t * t + 72 * c - 58 * ep2) * A ** 5) / 120),
    k0 * (M + N * Math.tan(p) * ((A * A) / 2 + ((5 - t + 9 * c + 4 * c * c) * A ** 4) / 24 + ((61 - 58 * t + t * t + 600 * c - 330 * ep2) * A ** 6) / 720)),
  ];
}

// --- Heights -----------------------------------------------------------------------------------

async function loadHeights(): Promise<(lat: number, lon: number) => number> {
  const part = (url: string, level: number, b: Bounds) => readPart(url, level, b.west, b.east, b.south, b.north);
  const [near26, near27, far26, far27, cop25, cop26] = await Promise.all([
    part(usgs('n26w098'), 0, NEAR), part(usgs('n27w098'), 0, NEAR), part(usgs('n26w098'), 1, AREA), part(usgs('n27w098'), 1, AREA), part(COPERNICUS, 0, AREA), part(COPERNICUS_N, 0, AREA),
  ]);
  const h = [0];
  // (The no-data value is far below any ground.)
  const from = (r: Raster | null, lat: number, lon: number) => (at(r, lon, lat, h) && h[0] > -100 && h[0] < 1000 ? h[0] : null);
  return (lat, lon) => {
    const n = lat >= 26;
    const v = from(n ? near27 : near26, lat, lon) ?? from(n ? far27 : far26, lat, lon) ?? from(n ? cop26 : cop25, lat, lon) ?? 0;
    return v * smooth(inside(AREA, lat, lon) / FADE_M);
  };
}

// --- Imagery ----------------------------------------------------------------------------------

async function loadPicture(height: (lat: number, lon: number) => number) {
  const [e0, n0] = utm14(AREA.south, AREA.west);
  const [e1, n1] = utm14(AREA.north, AREA.east);
  const s2 = readPart(S2_SCENE, 0, e0 - 1500, e1 + 1500, n0 - 1500, n1 + 1500);
  // The survey at half size over the launch site, a quarter elsewhere.
  const cells = Promise.all(noaaCells().map(async (c) => {
    const far = Math.hypot(((c.west + c.east) / 2 - CENTER.lon) * M_LON, ((c.north + c.south) / 2 - CENTER.lat) * M_LAT);
    return { c, r: await readPart(NOAA_BASE + c.name, far < 1300 ? 1 : 2, c.west - 1, c.east + 1, c.south - 1, c.north + 1), z: far < 1300 ? TOP : TOP - 1 };
  }));
  const globe = await sharp(resolve(ROOT, 'public/globe/earth.jpg')).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const world: Raster = { x0: -180 + 180 / globe.info.width, y0: 90 - 90 / globe.info.height, dx: 360 / globe.info.width, dy: 180 / globe.info.height, w: globe.info.width, h: globe.info.height, n: 3, data: globe.data };
  const satellite = await s2;
  if (!satellite) throw new Error('the satellite picture does not cover the area');
  const survey = await cells;
  const byCell = new Map(survey.map((s) => [`${Math.floor(((s.c.west + s.c.east) / 2) * 80)},${Math.floor(((s.c.south + s.c.north) / 2) * 80)}`, s]));
  const cellAt = (lat: number, lon: number) => byCell.get(`${Math.floor(lon * 80)},${Math.floor(lat * 80)}`);

  // The satellite's picture laid out by longitude and latitude, once, at its own 10 m.
  const flat: Raster = { x0: AREA.west, y0: AREA.north, dx: 10 / M_LON, dy: 10 / M_LAT, w: 4001, h: 4001, n: 3, data: new Uint8Array(4001 * 4001 * 3) };
  const q = [0, 0, 0];
  for (let j = 0; j < flat.h; j++) {
    for (let i = 0; i < flat.w; i++) {
      const [e, n] = utm14(flat.y0 - j * flat.dy, flat.x0 + i * flat.dx);
      if (at(satellite, e, n, q)) (flat.data as Uint8Array).set(q, (j * flat.w + i) * 3);
    }
  }
  const sat = (lat: number, lon: number, out: number[]) => at(flat, lon, lat, out);
  /** The survey, and how much of it shows: all of it inside, none at its edges. */
  const px = [0, 0, 0, 0];
  const shot = (lat: number, lon: number, out: number[]) => {
    const s = cellAt(lat, lon);
    if (!s?.r || !at(s.r, lon, lat, px) || px[3] < 250) return 0;
    let d = FEATHER_M;
    // (Only an edge with no cell over it is an edge.)
    const near = (dLat: number, dLon: number, m: number) => {
      if (m < d && !cellAt(lat + dLat, lon + dLon)) d = m;
    };
    near(1 / 80, 0, (s.c.north - lat) * M_LAT);
    near(-1 / 80, 0, (lat - s.c.south) * M_LAT);
    near(0, 1 / 80, (s.c.east - lon) * M_LON);
    near(0, -1 / 80, (lon - s.c.west) * M_LON);
    for (let c = 0; c < 3; c++) out[c] = px[c];
    return smooth(d / FEATHER_M);
  };

  // The survey's colours brought to the satellite's, over the dry land they share.
  const sum = Array.from({ length: 3 }, () => [0, 0, 0, 0]);
  let n = 0;
  const [a, b] = [[0, 0, 0, 0], [0, 0, 0, 0]];
  for (const { c } of survey) {
    for (let i = 0.02; i < 1; i += 0.02) {
      for (let j = 0.02; j < 1; j += 0.02) {
        const [lat, lon] = [c.south + i / 80, c.west + j / 80];
        if (height(lat, lon) < 0.7 || shot(lat, lon, a) < 0.99 || !sat(lat, lon, b)) continue;
        for (let k = 0; k < 3; k++) [a[k], a[k] * a[k], b[k], b[k] * b[k]].forEach((v, q) => (sum[k][q] += v));
        n++;
      }
    }
  }
  const match = sum.map(([x, xx, y, yy]) => {
    const [mx, my] = [x / n, y / n];
    // (The satellite blurs what the survey sees sharp: the contrast isn't to be brought down to its.)
    const gain = Math.max(0.8, Math.min(1.3, Math.sqrt((yy / n - my * my) / (xx / n - mx * mx))));
    return { gain, add: my - gain * mx };
  });
  console.log('the survey’s colour matched:', match.map((m) => `x${m.gain.toFixed(2)} ${m.add >= 0 ? '+' : ''}${m.add.toFixed(0)}`).join(', '));

  const colour = (lat: number, lon: number, out: number[]) => {
    const w = shot(lat, lon, a);
    if (w < 1) under(lat, lon, out);
    if (w > 0) for (let k = 0; k < 3; k++) out[k] = (w < 1 ? out[k] * (1 - w) : 0) + (a[k] * match[k].gain + match[k].add) * w;
  };
  /** What's there without the survey. */
  const under = (lat: number, lon: number, out: number[]) => {
    const area = smooth(inside(AREA, lat, lon) / FADE_M);
    if (area < 1) at(world, lon, lat, out);
    if (area > 0 && sat(lat, lon, b)) for (let k = 0; k < 3; k++) out[k] = (area < 1 ? out[k] * (1 - area) : 0) + b[k] * area;
  };
  return { colour, survey };
}

async function buildImagery({ colour, survey }: Awaited<ReturnType<typeof loadPicture>>): Promise<Record<number, Bitset>> {
  const bits: Record<number, Bitset> = {};
  const has = (z: number, x: number, y: number) => {
    const r = tileRange(z);
    if (!bits[z] || x < r.x0 || x > r.x1 || y < r.y0 || y > r.y1) return false;
    const i = bitIndex(z, x, y);
    return ((bits[z][i >> 3] >> (i & 7)) & 1) === 1;
  };
  const kept = new Map<string, Buffer>();
  for (let z = TOP; z >= MIN_ZOOM; z--) {
    bits[z] = newBits(z);
    const whole = tileRange(z);
    const tiles = new Set<string>();
    const add = (b: Bounds) => {
      const r = tileRange(z, b);
      for (let x = Math.max(r.x0, whole.x0); x <= Math.min(r.x1, whole.x1); x++) for (let y = Math.max(r.y0, whole.y0); y <= Math.min(r.y1, whole.y1); y++) tiles.add(`${x}/${y}`);
    };
    if (z <= S2_ZOOM) add(AREA);
    for (const s of survey) if (s.r && z <= s.z) add(s.c);
    const jobs = [...tiles].map((k) => k.split('/').map(Number));
    const below = new Map(kept);
    kept.clear();
    let next = 0;
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (next < jobs.length) {
        const [x, y] = jobs[next++];
        const size = 512;
        // A tile is drawn at twice its size and halved: from the four under it where there are
        // some, else (and for any that's missing) from the pictures themselves.
        const raw = Buffer.alloc(size * size * 3);
        const c = [0, 0, 0, 0];
        for (let q = 0; q < 4; q++) {
          const [dx, dy] = [q & 1, q >> 1];
          const key = `${2 * x + dx}/${2 * y + dy}`;
          const kid = has(z + 1, 2 * x + dx, 2 * y + dy) ? below.get(key) : undefined;
          for (let j = 0; j < T; j++) {
            const oy = dy * T + j;
            if (kid) {
              kid.copy(raw, (oy * size + dx * T) * 3, j * T * 3, (j + 1) * T * 3);
              continue;
            }
            const lat = tileYToLat(y + (oy + 0.5) / size, z);
            for (let i = 0; i < T; i++) {
              const ox = dx * T + i;
              colour(lat, tileXToLon(x + (ox + 0.5) / size, z), c);
              for (let k = 0; k < 3; k++) raw[(oy * size + ox) * 3 + k] = Math.max(0, Math.min(255, Math.round(c[k])));
            }
          }
        }
        const small = await sharp(raw, { raw: { width: size, height: size, channels: 3 } }).resize(T, T, { kernel: 'lanczos3' }).raw().toBuffer();
        kept.set(`${x}/${y}`, small);
        write(resolve(OUT, `img/${z}/${x}/${y}.jpg`), await sharp(small, { raw: { width: T, height: T, channels: 3 } }).jpeg({ quality: 86 }).toBuffer());
        setBit(bits[z], bitIndex(z, x, y));
      }
    }));
    console.log(`imagery z${z}: ${jobs.length} tiles`);
  }
  return bits;
}

async function main() {
  const index = resolve(LIVE, 'index.json');
  if (existsSync(index) && !process.argv.includes('--force') && !(JSON.parse(readFileSync(index, 'utf8')) as { starter?: boolean }).starter) {
    console.error('public/terrain already has the full terrain: nothing done. (npm run terrain:starter -- --force puts the starter in its place.)');
    process.exitCode = 1;
    return;
  }
  const t0 = Date.now();
  rmSync(OUT, { recursive: true, force: true });
  console.log('reading the heights ...');
  const height = await loadHeights();
  console.log(`reading the pictures ... (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  const picture = await loadPicture(height);
  console.log(`building ... (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  const siteHeight = siteHeightFrom(height);
  console.log(`launch site ground: ${siteHeight.toFixed(2)} m, water below ${WATER_LEVEL} m`);
  const dem = await buildDem(height, siteHeight, (z) => (z > S2_ZOOM ? NEAR : AREA));
  const img = await buildImagery(picture);
  await bakeWater(img, height);
  // (The buildings' file isn't one that can be fetched here: the game has its own few besides.)
  const facilities = existsSync(resolve(SRC, 'osm.json')) ? buildFacilities(height, siteHeight) : [];
  write(resolve(OUT, 'facilities.json'), Buffer.from(JSON.stringify({ facilities })));
  writeIndex(siteHeight, img, dem, {
    imagery: 'NOAA National Geodetic Survey, Emergency Response Imagery, flight GC2601a, 18 January 2026 (public domain)',
    s2: 'Contains modified Copernicus Sentinel data 2026',
    elevation: 'USGS 3DEP (public domain); Copernicus GLO-30 DEM (© DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018, provided under COPERNICUS by the European Union and ESA)',
    ...(facilities.length ? { facilities: '© OpenStreetMap contributors (ODbL)' } : {}),
  }, { starter: true });
  swapIn();
  console.log(`done in ${((Date.now() - t0) / 1000).toFixed(0)} s: npm run dev`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

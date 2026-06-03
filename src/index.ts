import axios from 'axios';
import * as dotenv from 'dotenv';
import geohash from 'ngeohash';
import sharp from 'sharp';
import wellknown from 'wellknown';
import * as turf from '@turf/turf';
import * as fs from 'fs';
import * as path from 'path';

dotenv.config();

const API_KEY = process.env.DGIS_API_KEY;

if (!API_KEY) {
  throw new Error('Не найден DGIS_API_KEY в файле .env');
}

const GEOHASH = process.argv[2];

if (!GEOHASH) {
  console.error('Ошибка: геохеш не указан.');
  console.log('Пример запуска: npm start -- uf7dhpx');
  process.exit(1);
}

const ZOOM = 12;
const TILE_SIZE = 256;
const DURATION_SECONDS = 30 * 60;

type LonLat = {
  lon: number;
  lat: number;
};

function validateGeohash(value: string): boolean {
  return /^[0123456789bcdefghjkmnpqrstuvwxyz]+$/i.test(value);
}

function lonLatToTile(lon: number, lat: number, zoom: number) {
  const latRad = (lat * Math.PI) / 180;
  const n = Math.pow(2, zoom);

  const x = Math.floor(((lon + 180) / 360) * n);

  const y = Math.floor(
    ((1 -
      Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) /
      2) *
      n
  );

  return { x, y };
}

function lonLatToGlobalPixel(lon: number, lat: number, zoom: number) {
  const sinLat = Math.sin((lat * Math.PI) / 180);
  const n = Math.pow(2, zoom) * TILE_SIZE;

  const x = ((lon + 180) / 360) * n;

  const y =
    (0.5 -
      Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) *
    n;

  return { x, y };
}

function polygonCoordinatesToSvgPath(
  coordinates: any,
  minTileX: number,
  minTileY: number
): string {
  let path = '';

  for (const polygon of coordinates) {
    for (const ring of polygon) {
      ring.forEach((point: number[], index: number) => {
        const lon = point[0];
        const lat = point[1];

        const globalPixel = lonLatToGlobalPixel(lon, lat, ZOOM);

        const localX = globalPixel.x - minTileX * TILE_SIZE;
        const localY = globalPixel.y - minTileY * TILE_SIZE;

        if (index === 0) {
          path += `M ${localX} ${localY} `;
        } else {
          path += `L ${localX} ${localY} `;
        }
      });

      path += 'Z ';
    }
  }

  return path;
}

async function buildIsochrone(center: LonLat) {
  const url = `https://routing.api.2gis.com/isochrone/2.0.0?key=${API_KEY}`;

  const response = await axios.post(
    url,
    {
      start: {
        lat: center.lat,
        lon: center.lon,
      },
      durations: [DURATION_SECONDS],
      reverse: false,
      transport: 'walking',
      format: 'wkt',
      detailing: 0.7,
    },
    {
      headers: {
        'Content-Type': 'application/json',
      },
    }
  );

  const isochrones = response.data?.isochrones;

  if (!isochrones || isochrones.length === 0) {
    throw new Error('Isochrone API не вернул изохрону.');
  }

  const geometryWkt = isochrones[0].geometry;

  if (!geometryWkt) {
    throw new Error('В ответе Isochrone API нет geometry.');
  }

  const geometryGeoJson = wellknown.parse(geometryWkt);

  if (!geometryGeoJson) {
    throw new Error('Не удалось преобразовать WKT изохроны в GeoJSON.');
  }

  const feature = turf.feature(geometryGeoJson as any);

  return feature;
}

async function downloadTile(z: number, x: number, y: number): Promise<Buffer> {
  const host = Math.abs(x + y) % 5;

  const url = `https://tile${host}.maps.2gis.com/v2/tiles/online_sd/${z}/${x}/${y}.png?key=${API_KEY}`;

  const response = await axios.get(url, {
    responseType: 'arraybuffer',
  });

  return Buffer.from(response.data);
}

async function createTileImage(bbox: number[], isochroneFeature: any) {
  const [minLon, minLat, maxLon, maxLat] = bbox;

  const topLeftTile = lonLatToTile(minLon, maxLat, ZOOM);
  const bottomRightTile = lonLatToTile(maxLon, minLat, ZOOM);

  const minX = topLeftTile.x;
  const maxX = bottomRightTile.x;
  const minY = topLeftTile.y;
  const maxY = bottomRightTile.y;

  const tileCountX = maxX - minX + 1;
  const tileCountY = maxY - minY + 1;

  const width = tileCountX * TILE_SIZE;
  const height = tileCountY * TILE_SIZE;

  console.log('Bounding box изохроны:', bbox);
  console.log('Диапазон тайлов:', {
    zoom: ZOOM,
    minX,
    maxX,
    minY,
    maxY,
    tileCountX,
    tileCountY,
  });

  const composites: sharp.OverlayOptions[] = [];

  for (let x = minX; x <= maxX; x++) {
    for (let y = minY; y <= maxY; y++) {
      console.log(`Скачивается тайл z=${ZOOM}, x=${x}, y=${y}`);

      const tileBuffer = await downloadTile(ZOOM, x, y);

      composites.push({
        input: tileBuffer,
        left: (x - minX) * TILE_SIZE,
        top: (y - minY) * TILE_SIZE,
      });
    }
  }

  const geometry = isochroneFeature.geometry;

  let svgPath = '';

  if (geometry.type === 'MultiPolygon') {
    svgPath = polygonCoordinatesToSvgPath(geometry.coordinates, minX, minY);
  } else if (geometry.type === 'Polygon') {
    svgPath = polygonCoordinatesToSvgPath([geometry.coordinates], minX, minY);
  } else {
    throw new Error(`Неподдерживаемый тип геометрии: ${geometry.type}`);
  }

  const svgOverlay = Buffer.from(`
    <svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
      <path
        d="${svgPath}"
        fill="rgba(0, 152, 234, 0.35)"
        stroke="rgba(0, 80, 200, 1)"
        stroke-width="4"
      />
    </svg>
  `);

  composites.push({
    input: svgOverlay,
    left: 0,
    top: 0,
  });

  const outputDir = path.join(process.cwd(), 'output');

  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir);
  }

  const outputPath = path.join(outputDir, `isochrone-${GEOHASH}.png`);

  await sharp({
    create: {
      width,
      height,
      channels: 4,
      background: '#ffffff',
    },
  })
    .composite(composites)
    .png()
    .toFile(outputPath);

  return outputPath;
}

async function main() {
  if (!validateGeohash(GEOHASH)) {
    console.error('Ошибка: указан некорректный геохеш.');
    console.log(
      'Геохеш может содержать только символы base32: 0-9 и буквы bcdefghjkmnpqrstuvwxyz.'
    );
    process.exit(1);
  }

  const decoded = geohash.decode(GEOHASH);

  const center: LonLat = {
    lat: decoded.latitude,
    lon: decoded.longitude,
  };

  console.log('Входной геохеш:', GEOHASH);
  console.log('Центр геохеша:', center);
  console.log('Строится изохрон 30 минут...');

  const isochroneFeature = await buildIsochrone(center);

  const bbox = turf.bbox(isochroneFeature);

  console.log('Получена изохрона. Формируется изображение из тайлов...');

 const imagePath = await createTileImage(bbox, isochroneFeature);

  const geoJsonPath = path.join(
    process.cwd(),
    'output',
    `isochrone-${GEOHASH}.geojson`
  );

  fs.writeFileSync(
    geoJsonPath,
    JSON.stringify(isochroneFeature, null, 2),
    'utf-8'
  );

  console.log('Готово.');
  console.log('Изображение тайлов:', imagePath);
  console.log('GeoJSON изохроны:', geoJsonPath);
}

main().catch((error) => {
  console.error('Ошибка выполнения программы:');

  if (axios.isAxiosError(error)) {
    console.error('Статус:', error.response?.status);
    console.error('Ответ API:', error.response?.data);
  } else {
    console.error(error.message);
  }

  process.exit(1);
});
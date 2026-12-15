import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bearing, formatAgo, formatClock, formatDistance, formatDuration, haversine, normalizeCode, toGpx,
} from '../web/js/geo.js';

test('haversine: São Paulo -> Rio ≈ 358 km', () => {
  const d = haversine(-23.5505, -46.6333, -22.9068, -43.1729);
  assert.ok(d > 350_000 && d < 365_000, `distância ${d}`);
});

test('haversine: mesmo ponto = 0', () => {
  assert.equal(haversine(10, 10, 10, 10), 0);
});

test('bearing: norte, leste, sul, oeste', () => {
  assert.ok(Math.abs(bearing(0, 0, 1, 0) - 0) < 0.01);
  assert.ok(Math.abs(bearing(0, 0, 0, 1) - 90) < 0.01);
  assert.ok(Math.abs(bearing(1, 0, 0, 0) - 180) < 0.01);
  assert.ok(Math.abs(bearing(0, 1, 0, 0) - 270) < 0.01);
});

test('formatDistance', () => {
  assert.equal(formatDistance(42.4), '42 m');
  assert.equal(formatDistance(1500), '1.50 km');
  assert.equal(formatDistance(25_000), '25.0 km');
  assert.equal(formatDistance(NaN), '--');
});

test('formatAgo', () => {
  assert.equal(formatAgo(1000), 'agora');
  assert.equal(formatAgo(12_000), '12 s');
  assert.equal(formatAgo(180_000), '3 min');
  assert.equal(formatAgo(7_500_000), '2 h 5 min');
});

test('formatDuration', () => {
  assert.equal(formatDuration(20), '1 min');
  assert.equal(formatDuration(480), '8 min');
  assert.equal(formatDuration(3900), '1 h 5 min');
});

test('formatClock', () => {
  assert.equal(formatClock(65), '1:05');
  assert.equal(formatClock(3723), '1:02:03');
  assert.equal(formatClock(-5), '0:00');
});

test('normalizeCode', () => {
  assert.equal(normalizeCode(' a7k-9p2 '), 'A7K9P2');
  assert.equal(normalizeCode(null), '');
});

test('toGpx gera XML válido e escapa o nome', () => {
  const xml = toGpx([{ lat: 1, lng: 2, ts: 0 }, { lat: 1.5, lng: 2.5 }], 'A & <B>');
  assert.match(xml, /<name>A &amp; &lt;B&gt;<\/name>/);
  assert.match(xml, /<trkpt lat="1.000000" lon="2.000000"><time>1970-01-01T00:00:00.000Z<\/time><\/trkpt>/);
  assert.equal((xml.match(/<trkpt /g) || []).length, 2);
});

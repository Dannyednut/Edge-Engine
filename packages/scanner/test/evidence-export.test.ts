/**
 * EM-OPS-002-R1 §4 — Evidence-export mechanism tests.
 * Deterministic: temp fixtures only, no network, no repository data.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportEvidence, verifyExport, EVIDENCE_SCHEMA_VERSION, type EvidenceManifest } from '../src/lib/evidence-export.js';

let tmp: string;

afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

function newTmp(): string {
  tmp = mkdtempSync(join(tmpdir(), 'emops002-evidence-'));
  return tmp;
}

function writeSource(name: string, lines: unknown[]): string {
  const p = join(tmp, name);
  writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return p;
}

describe('EM-OPS-002-R1 §4 evidence export', () => {
  it('E1 envelopes carry schema version, source identity and timestamps', () => {
    const dir = newTmp();
    const src = writeSource('obs.jsonl', [{ ts: '2026-10-13T12:27:57Z', source: 'defillama', value: 1.93 }]);
    const { outDir, manifest } = exportEvidence([{ id: 'obs', path: src }], join(dir, 'out'));
    const lines = readFileSync(join(outDir, 'records.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(1);
    expect(lines[0].schemaVersion).toBe(EVIDENCE_SCHEMA_VERSION);
    expect(lines[0].sourceId).toBe('obs');
    expect(lines[0].exportedAt).toBeTruthy();
    expect(lines[0].recordId).toMatch(/^[0-9a-f]{16}$/);
    expect(lines[0].payload).toEqual({ ts: '2026-10-13T12:27:57Z', source: 'defillama', value: 1.93 });
    expect(manifest.sources[0].id).toBe('obs');
    expect(manifest.sources[0].sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('E2 manifest SHA-256 hashes verify against files and sources', () => {
    const dir = newTmp();
    const a = writeSource('a.jsonl', [{ ts: '2026-01-01T00:00:00Z', n: 1 }]);
    const b = writeSource('b.jsonl', [{ ts: '2026-01-01T00:30:00Z', n: 2 }]);
    const { outDir } = exportEvidence([{ id: 'a', path: a }, { id: 'b', path: b }], join(dir, 'out'));
    expect(verifyExport(outDir)).toEqual([]);
    // Tamper with the export → verification must fail.
    const rec = join(outDir, 'records.jsonl');
    writeFileSync(rec, readFileSync(rec, 'utf8') + '{"tampered":true}\n');
    expect(verifyExport(outDir).length).toBeGreaterThan(0);
  });

  it('E3 duplicates are dropped from the canonical export but counted and listed', () => {
    const dir = newTmp();
    const rec = { ts: '2026-10-14T00:00:00Z', blockNumber: 100, v: 'x' };
    const src = writeSource('dup.jsonl', [rec, rec, rec]);
    const { outDir, manifest } = exportEvidence([{ id: 'dup', path: src }], join(dir, 'out'));
    const lines = readFileSync(join(outDir, 'records.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.filter((l) => !l.__gap)).toHaveLength(1);
    expect(manifest.sources[0].recordsRead).toBe(3);
    expect(manifest.sources[0].recordsExported).toBe(1);
    expect(manifest.sources[0].duplicateRecords).toBe(2);
    expect(manifest.sources[0].duplicateRecordIds).toHaveLength(2);
  });

  it('E4 sequence-counter holes are retained as explicit gap records', () => {
    const dir = newTmp();
    const src = writeSource('seq.jsonl', [
      { ts: '2026-10-14T00:00:00Z', n: 1 },
      { ts: '2026-10-14T00:30:00Z', n: 2 },
      { ts: '2026-10-14T01:00:00Z', n: 5 }, // 3 and 4 missing
    ]);
    const { outDir, manifest } = exportEvidence([{ id: 'seq', path: src, sequenceKey: 'n' }], join(dir, 'out'));
    const lines = readFileSync(join(outDir, 'records.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const gaps = lines.filter((l) => l.__gap);
    expect(gaps).toHaveLength(2);
    expect(gaps.map((g) => g.missing.n).sort()).toEqual([3, 4]);
    expect(gaps[0].reason).toContain('sequence counter hole');
    expect(manifest.totals.gapRecords).toBe(2);
    expect(manifest.totals.recordsExported).toBe(5); // 3 records + 2 gaps
  });

  it('E5 cadence gaps are explicit; payloads are never fabricated to fill them', () => {
    const dir = newTmp();
    const src = writeSource('cad.jsonl', [
      { ts: '2026-10-14T00:00:00Z', blockNumber: 1, v: 'a' },
      // expected cadence 30m; next record arrives 3h later
      { ts: '2026-10-14T03:00:00Z', blockNumber: 2, v: 'b' },
    ]);
    const { outDir, manifest } = exportEvidence([{ id: 'cad', path: src, cadenceMinutes: 30 }], join(dir, 'out'));
    const lines = readFileSync(join(outDir, 'records.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const gaps = lines.filter((l) => l.__gap);
    expect(gaps).toHaveLength(1);
    expect(gaps[0].missing).toEqual({ fromTs: '2026-10-14T00:00:00Z', toTs: '2026-10-14T03:00:00Z' });
    expect(gaps[0].reason).toContain('cadence');
    // Payloads preserved verbatim, in order, with no synthetic fills.
    const payloads = lines.filter((l) => !l.__gap).map((l) => l.payload);
    expect(payloads).toEqual([
      { ts: '2026-10-14T00:00:00Z', blockNumber: 1, v: 'a' },
      { ts: '2026-10-14T03:00:00Z', blockNumber: 2, v: 'b' },
    ]);
    expect(manifest.totals.gapRecords).toBe(1);
  });

  it('E6 empty and missing-source edge cases stay explicit, not silent', () => {
    const dir = newTmp();
    const empty = writeSource('empty.jsonl', []);
    const { outDir, manifest } = exportEvidence([{ id: 'empty', path: empty }], join(dir, 'out'));
    expect(manifest.sources[0].recordsRead).toBe(0);
    expect(manifest.sources[0].recordsExported).toBe(0);
    expect(manifest.totals.exportIntegrityVerified).toBe(true);
    expect(verifyExport(outDir)).toEqual([]);
    // A zero-byte records.jsonl exists — the export is explicit about emptiness.
    expect(existsSync(join(outDir, 'records.jsonl'))).toBe(true);
  });

  it('E7 malformed lines are retained verbatim and reported', () => {
    const dir = newTmp();
    const p = join(tmp, 'bad.jsonl');
    writeFileSync(p, '{"ts":"2026-10-14T00:00:00Z",n:1}\n{"ts":"2026-10-14T00:30:00Z","n":2}\n');
    const { outDir, manifest } = exportEvidence([{ id: 'bad', path: p }], join(dir, 'out'));
    expect(manifest.sources[0].malformedLines).toBe(1);
    const lines = readFileSync(join(outDir, 'records.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const malformed = lines.find((l) => l.payload?.__malformed);
    expect(malformed).toBeTruthy();
    expect(malformed.payload.raw).toBe('{"ts":"2026-10-14T00:00:00Z",n:1}');
    // malformed lines are exported verbatim AND counted; recordsRead = all lines read
    expect(manifest.totals.recordsRead).toBe(2);
  });

  // ── EM-OPS-002-R2 §4 — integrity vs source completeness ───────────────

  it('E8 source coverage is reported separately from export integrity', () => {
    const dir = newTmp();
    // One source with gaps + duplicates, one clean source.
    const dup = writeSource('dup.jsonl', [
      { ts: '2026-10-14T00:00:00Z', n: 1 },
      { ts: '2026-10-14T00:00:00Z', n: 1 }, // duplicate
      { ts: '2026-10-14T03:00:00Z', n: 2 }, // cadence gap (30m expected)
    ]);
    const clean = writeSource('clean.jsonl', [{ ts: '2026-10-14T00:00:00Z', n: 1 }]);
    const { manifest } = exportEvidence(
      [{ id: 'dup', path: dup, cadenceMinutes: 30 }, { id: 'clean', path: clean }],
      join(dir, 'out'),
    );
    // Integrity: the artifact was written + hash-verified → true regardless of
    // source gaps/duplicates.
    expect(manifest.totals.exportIntegrityVerified).toBe(true);
    // Source completeness: gaps and duplicates are source issues, counted per
    // source, NOT rolled into the integrity flag.
    expect(manifest.totals.sourceCoverage.sourcesWithGaps).toBe(1);
    expect(manifest.totals.sourceCoverage.sourcesWithDuplicates).toBe(1);
    expect(manifest.totals.sourceCoverage.sourcesWithMalformed).toBe(0);
    expect(manifest.totals.sourceCoverage.note).toContain('independent of export integrity');
    // The old misleading `complete` field is gone.
    expect((manifest.totals as Record<string, unknown>).complete).toBeUndefined();
  });

  it('E9 gap-detection assumptions are preserved so a reviewer can reproduce the classification', () => {
    const dir = newTmp();
    const src = writeSource('seq.jsonl', [
      { ts: '2026-10-14T00:00:00Z', n: 1 },
      { ts: '2026-10-14T00:30:00Z', n: 2 },
      { ts: '2026-10-14T01:00:00Z', n: 5 }, // 3,4 missing
    ]);
    const { manifest } = exportEvidence([{ id: 'seq', path: src, sequenceKey: 'n', cadenceMinutes: 30 }], join(dir, 'out'));
    // Per-source assumptions are carried into the manifest.
    expect(manifest.sources[0].sequenceKey).toBe('n');
    expect(manifest.sources[0].cadenceMinutes).toBe(30);
    // The rules are recorded at the manifest level so the gap classification is
    // reproducible without reading the source code.
    expect(manifest.gapDetection.sequenceHoleRule).toContain('sequenceKey');
    expect(manifest.gapDetection.sequenceHoleRule).toContain('prevSeq+1');
    expect(manifest.gapDetection.cadenceRule).toContain('cadenceMinutes*1.5');
    // And the rules reproduce: 2 sequence holes (3,4) → 2 gap records.
    expect(manifest.totals.gapRecords).toBeGreaterThanOrEqual(2);
  });
});

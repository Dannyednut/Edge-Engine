/**
 * evidence-export.ts — CLI for the evidence-export mechanism.
 * (EM-OPS-002-R1 §4.)
 *
 * Usage:
 *   tsx packages/scanner/src/runners/evidence-export.ts \
 *     --source khope-cadence=data/khope-study/cadence-observations.jsonl \
 *     --source khope-defi=data/khope-study/observations.jsonl \
 *     --cadence khope-cadence=30 \
 *     [--out evidence/exports/<dir>] [--bundle]
 *
 * Reads local evidence files only (no network, no API calls). Writes a
 * self-contained export directory (records.jsonl + manifest.json with
 * SHA-256 hashes) that the Supervisor can pull and verify independently
 * of this runtime; --bundle additionally produces a single tar.gz.
 *
 * The export path is designed for Supervisor-side verification:
 *   python3 -c "..." or any SHA-256 tool can re-hash the files listed in
 *   manifest.json and compare — see verifyExport() for the reference check.
 */
import { exportEvidence, verifyExport, bundleExport, type EvidenceSourceSpec } from '../lib/evidence-export.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

function parseArgPairs(prefix: string, args: string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === prefix) {
      const v = args[++i];
      if (!v) throw new Error(`${prefix} requires id=value`);
      const eq = v.indexOf('=');
      if (eq < 1) throw new Error(`${prefix} expects id=value, got ${v}`);
      map.set(v.slice(0, eq), v.slice(eq + 1));
    }
  }
  return map;
}

function argValue(name: string, args: string[]): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function hasFlag(name: string, args: string[]): boolean {
  return args.includes(name);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('--help')) {
    console.log('Usage: evidence-export --source id=path [--source id=path ...] [--cadence id=minutes] [--seq id=field] [--out DIR] [--bundle]');
    process.exit(args.includes('--help') ? 0 : 2);
  }

  const srcMap = parseArgPairs('--source', args);
  if (srcMap.size === 0) {
    console.error('ERROR: at least one --source id=path is required');
    process.exit(2);
  }
  const cadence = parseArgPairs('--cadence', args);
  const seqKeys = parseArgPairs('--seq', args);

  const sources: EvidenceSourceSpec[] = [...srcMap.entries()].map(([id, path]) => ({
    id,
    path,
    cadenceMinutes: cadence.has(id) ? Number(cadence.get(id)) : undefined,
    sequenceKey: seqKeys.get(id),
  }));

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, 'Z');
  const outDir = argValue('--out', args) ?? join('evidence', 'exports', `evidence-export-${stamp}`);

  const { manifest } = exportEvidence(sources, outDir);

  const mismatches = verifyExport(outDir);
  if (mismatches.length > 0) {
    console.error('ERROR: export failed integrity verification:');
    for (const m of mismatches) console.error(`  ${m}`);
    process.exit(1);
  }

  let bundleLine = '';
  if (hasFlag('--bundle', args)) {
    const archive = bundleExport(outDir);
    bundleLine = `\nBundle: ${archive}`;
  }

  const cov = manifest.totals.sourceCoverage;
  const summary = [
    `Evidence export complete (schema ${manifest.schemaVersion})`,
    `  export id : ${manifest.exportId}`,
    `  out dir   : ${outDir}`,
    ...manifest.sources.map((s) =>
      `  source ${s.id}: ${s.recordsExported} exported ` +
      `(${s.gapRecords} gaps, ${s.duplicateRecords} duplicates, ${s.malformedLines} malformed) ` +
      `span ${s.firstPayloadTs ?? '?'} .. ${s.lastPayloadTs ?? '?'}` +
      `${s.cadenceMinutes ? ` [cadence ${s.cadenceMinutes}m]` : ''}${s.sequenceKey ? ` [seqKey ${s.sequenceKey}]` : ''}`
    ),
    `  totals    : ${manifest.totals.recordsExported} records; exportIntegrityVerified=${manifest.totals.exportIntegrityVerified}`,
    `  coverage  : ${cov.sourcesWithGaps} source(s) with gaps, ${cov.sourcesWithDuplicates} with duplicates, ${cov.sourcesWithMalformed} malformed (source completeness, separate from integrity)`,
    `  manifest  : ${join(outDir, 'manifest.json')} (SHA-256 verified on write)${bundleLine}`,
  ].join('\n');
  console.log(summary);
  writeFileSync(join(outDir, 'SUMMARY.txt'), summary + '\n');
}

main().catch((e) => {
  console.error(`evidence-export failed: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});

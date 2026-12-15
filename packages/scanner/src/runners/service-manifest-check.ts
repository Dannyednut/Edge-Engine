/**
 * service-manifest-check.ts — enforces the safe service manifest at the
 * actual launch/control boundary. (EM-OPS-002-R2 §1.)
 *
 * The shell launcher (launch-all-daemons.sh) and control path (daemonctl.sh)
 * call this CLI before spawning any worker. A service is started ONLY when
 * this returns exit 0. Refused services (paper-only, disabled/suppressed,
 * restricted without scopes, messaging-write without an explicit scope,
 * excluded-from-fresh-start, or unclassified) are skipped with a REFUSED
 * line so the fleet never starts a service the manifest does not authorize.
 *
 * Usage:
 *   tsx packages/scanner/src/runners/service-manifest-check.ts <serviceId> [script]
 *      [--scope SCOPE]... [--has-env KEY]... [--json]
 *
 * The second positional argument is the script the caller intends to launch
 * (every shell launch entry point passes it). When present, the verdict also
 * enforces SCRIPT BINDING (EM-OPS-002-R3-R2 §3): the script must match the
 * entry's canonical script, so an allowed service ID paired with any other
 * script — including one whose own manifest identity is paper-only,
 * restricted or suppressed — is refused. Without the argument the check is
 * ID-only (operator queries, B1-style CLI use).
 *
 * Authorization model (the launch profile is fresh-start / general):
 *   - scopes: ONLY those passed explicitly via --scope. The launcher itself
 *     grants NO execution scopes, so restricted-execution services are
 *     refused at the boundary even when their signer env is present.
 *   - env: probed from the live process environment unless --has-env keys
 *     are given (tests use --has-env to avoid mutating process.env).
 *
 * Exit codes: 0 = allowed; 1 = refused (reasons printed); 2 = usage error.
 *
 * No network, no daemon start, no key access — this is a pure policy check.
 */
import { evaluateLaunch, evaluatePaperLaunch, type LaunchAuthorization } from '../lib/service-manifest.js';

function main(): void {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('--help')) {
    console.error('Usage: service-manifest-check <serviceId> [script] [--profile paper] [--scope SCOPE]... [--has-env KEY]... [--json] -- [child-args...]');
    process.exit(args.includes('--help') ? 0 : 2);
  }
  const serviceId = args[0].startsWith('--') ? '' : args[0];
  if (!serviceId) {
    console.error('ERROR: serviceId is required as the first positional argument');
    process.exit(2);
  }
  const rest = args.slice(1);
  // Second positional: the script the caller intends to launch. May be an
  // absolute path, repo-root-relative (the fleet convention), or cwd-relative.
  const script = rest.length > 0 && !rest[0].startsWith('--') ? rest[0] : undefined;
  const asJson = rest.includes('--json');

  const scopes: string[] = [];
  const hasEnvKeys = new Set<string>();
  // Launch profile (EM-OPS-003 §3): `--profile paper` selects the DEDICATED
  // paper-only verdict (evaluatePaperLaunch), which authorizes ONLY entries
  // explicitly marked paperOps and refuses every other class. Default is the
  // general boundary (evaluateLaunch), which keeps refusing paper-only
  // services — paper ops can never enter the general fleet through this CLI.
  let profile: 'general' | 'paper' = 'general';
  // Child argument vector: everything after a literal `--` separator. The
  // shell gate always passes `--` (even when the child takes no arguments),
  // so the bound vector is well-defined. Flags (--profile/--scope/--has-env/
  // --json) are consumed before the separator; this keeps child args like
  // `--loop` or `--notify` from being misread as checker flags (R4 §2).
  const childArgs: string[] = [];
  let sawSeparator = false;
  for (let i = script !== undefined ? 1 : 0; i < rest.length; i++) {
    const a = rest[i];
    if (sawSeparator) { childArgs.push(a); continue; }
    if (a === '--') { sawSeparator = true; continue; }
    if (a === '--profile') {
      const v = rest[++i];
      if (v !== 'paper' && v !== 'general') { console.error('ERROR: --profile requires "paper" or "general"'); process.exit(2); }
      profile = v;
    } else if (a === '--scope') {
      const v = rest[++i];
      if (!v) { console.error('ERROR: --scope requires a value'); process.exit(2); }
      scopes.push(v);
    } else if (a === '--has-env') {
      const v = rest[++i];
      if (!v) { console.error('ERROR: --has-env requires a key'); process.exit(2); }
      hasEnvKeys.add(v);
    } else if (a === '--json') {
      // flag, no value
    } else {
      console.error(`ERROR: unknown argument ${a}`);
      process.exit(2);
    }
  }

  // When --has-env is given, env presence is decided ONLY by those keys
  // (deterministic for tests). Otherwise probe the live process environment —
  // this is what the real launcher wants: a service that needs TELEGRAM creds
  // is refused when the operator has not provided them.
  const hasEnv: (k: string) => boolean = hasEnvKeys.size > 0
    ? (k) => hasEnvKeys.has(k)
    : (k) => process.env[k] !== undefined && process.env[k] !== '';

  const auth: LaunchAuthorization = { scopes, hasEnv };
  // Pass the child argument vector when the caller used the `--` separator
  // (the shell gate always does); otherwise leave it undefined (id-only /
  // id+script query mode, unchanged from before).
  const verdict = profile === 'paper'
    ? evaluatePaperLaunch(serviceId, auth, script, sawSeparator ? childArgs : undefined)
    : evaluateLaunch(serviceId, auth, script, sawSeparator ? childArgs : undefined);

  if (asJson) {
    console.log(JSON.stringify(verdict));
  } else if (verdict.allowed) {
    console.log(`ALLOWED ${serviceId} [${verdict.serviceClass}]`);
  } else {
    console.log(`REFUSED ${serviceId} [${verdict.serviceClass}] — ${verdict.reasons.join('; ')}`);
  }
  process.exit(verdict.allowed ? 0 : 1);
}

main();

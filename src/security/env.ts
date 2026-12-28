// Builds the environment an agent process gets. Allowlist first, then a deny pass, so a
// secret never reaches an agent even if someone adds its name to a passthrough list.

const BASE_ALLOW = [
  'PATH', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'COMSPEC', 'OS',
  'TEMP', 'TMP', 'TMPDIR',
  'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'USER',
  'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'CommonProgramFiles',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  'LANG', 'LC_ALL', 'TERM', 'NO_COLOR',
];

/** Names that must never pass, whatever the allowlist says. */
const DENY_PATTERNS: RegExp[] = [
  /KEY$/i, /_KEY_/i, /TOKEN/i, /SECRET/i, /PASSWORD/i, /PASSWD/i, /CREDENTIAL/i,
  /^SUPABASE_/i, /^DATABASE_URL$/i, /^DB_/i, /^PG/i, /^POSTGRES/i, /^MYSQL/i, /^REDIS_URL$/i,
  /^AWS_/i, /^AZURE_/i, /^GCP_/i, /^GOOGLE_APPLICATION_CREDENTIALS$/i,
  /^GH_/i, /^GITHUB_/i, /^GIT_ASKPASS$/i, /^SSH_AUTH_SOCK$/i, /^NPM_CONFIG__AUTH/i,
  /^STRIPE_/i, /^VERCEL_/i, /^NETLIFY_/i, /^EXPO_/i, /^EAS_/i, /^FIREBASE_/i, /^SENTRY_/i,
];

export function isDenied(name: string): boolean {
  return DENY_PATTERNS.some((re) => re.test(name));
}

export interface EnvOptions {
  passthrough?: string[];
  fixed?: Record<string, string>;
  source?: NodeJS.ProcessEnv;
}

/** A value such as https://user:pass@host or ?token=... carries a secret even if its name is allowed. */
export function carriesCredential(value: string): boolean {
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/\s]*@/i.test(value)) return true;
  return /[?&](token|key|api[_-]?key|secret|password|sig|signature|access_token)=/i.test(value);
}

export function buildAgentEnv(opts: EnvOptions = {}): Record<string, string> {
  const source = opts.source ?? process.env;
  const allow = new Set([...BASE_ALLOW, ...(opts.passthrough ?? [])].map((n) => n.toUpperCase()));
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (!allow.has(name.toUpperCase())) continue;
    if (isDenied(name)) continue;
    if (carriesCredential(value)) continue;
    env[name] = value;
  }
  for (const [name, value] of Object.entries(opts.fixed ?? {})) {
    if (isDenied(name)) throw new Error(`refusing to pass denied variable ${name} to an agent`);
    env[name] = value;
  }
  // Marks factory-driven calls so user hooks (e.g. the prompt recorder) can skip them.
  env.PROOFMILL_AGENT = '1';
  return env;
}

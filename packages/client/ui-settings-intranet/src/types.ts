/** Portable, redacted deployment diagnostic values carried by the Remote. */

/** Fixed, non-sensitive reason classes that the Client translates into repair advice. */
export type IntranetDiagnosis = 'not-tested' | 'available' | 'not-configured' | 'authentication' | 'timeout'
  | 'dns' | 'connection' | 'certificate' | 'empty-catalog' | 'cancelled' | 'unavailable'

/** Active process-confinement backend identifier carried to the Client, or `'unavailable'` when none exists. */
export type IntranetSandboxBackend = 'bwrap' | 'landlock' | 'seatbelt' | 'windows-acl' | 'custom' | 'unavailable'

/** Redacted report suitable for explicit user preview and JSON export. */
export interface IntranetReport {
  /** JSON report format revision. */
  version: 1
  /** UTC collection time. */
  generatedAt: string
  /** Platform facts without host names, user names, or filesystem paths. */
  environment: { platform: string; architecture: string; osRelease: string; nodeVersion: string; glibcVersion: string | null }
  /** Presence of launch configuration only; values and certificate paths never leave the Host. */
  network: {
    httpProxyConfigured: boolean
    httpsProxyConfigured: boolean
    allProxyConfigured: boolean
    noProxyConfigured: boolean
    extraCaConfigured: boolean
  }
  /** Active process-confinement backend without paths, runner arguments, or environment values. */
  readonly sandbox: { readonly backend: IntranetSandboxBackend | 'not-configured' }
  /** Model-directory reachability; availability does not assert inference compatibility. */
  gateway: { diagnosis: IntranetDiagnosis; modelCount: number | null; httpStatus: number | null }
}

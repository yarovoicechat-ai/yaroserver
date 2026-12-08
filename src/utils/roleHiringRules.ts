const ROLE_KEY_ALIASES: Record<string, string> = {
  owner: 'owner',
  operator: 'operator',
  countrymanager: 'countryManager',
  statemanager: 'stateManager',
  superadmin: 'superAdmin',
  admin: 'admin',
  bdleader: 'bdLeader',
  bd: 'bd',
  teamleader: 'teamLeader',
  agency: 'agency',
  coinseller: 'coinSeller',
  seller: 'coinSeller',
  customersupport: 'customerSupport',
  customerservice: 'customerSupport',
  support: 'customerSupport',
  cs: 'customerSupport',
  host: 'host',
  user: 'user',
};

/**
 * Strict hiring matrix: nobody can hire/create/refer their own post (same role)
 * or any higher post. Country Manager can never hire Country Manager, Operator, or Owner.
 */
export const ALLOWED_HIRE_ROLES: Record<string, string[]> = {
  owner: ['operator', 'countryManager', 'stateManager', 'superAdmin', 'admin', 'bdLeader', 'bd', 'agency', 'coinSeller', 'customerSupport', 'host', 'user'],
  operator: ['countryManager', 'stateManager', 'superAdmin', 'admin', 'bdLeader', 'bd', 'agency', 'coinSeller', 'customerSupport', 'host', 'user'],
  countryManager: ['stateManager', 'superAdmin', 'admin', 'bdLeader', 'bd', 'agency', 'customerSupport', 'host'],
  stateManager: ['superAdmin', 'admin', 'bdLeader', 'bd', 'agency', 'customerSupport', 'host'],
  superAdmin: ['admin', 'bdLeader', 'bd', 'agency', 'coinSeller', 'customerSupport', 'host'],
  admin: ['bdLeader', 'bd', 'agency', 'coinSeller', 'customerSupport', 'host'],
  bdLeader: ['bd', 'agency', 'customerSupport', 'host'],
  bd: ['agency', 'host'],
  agency: ['host'],
  coinSeller: [],
  customerSupport: [],
  host: [],
  user: [],
};

export const normalizeHireRoleKey = (rawRole?: string | null): string => {
  const cleaned = String(rawRole || '')
    .trim()
    .replace(/\s*request$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  return ROLE_KEY_ALIASES[cleaned] || 'user';
};

export const getAllowedHireRoles = (actorRole?: string | null): string[] => {
  const canonicalActor = normalizeHireRoleKey(actorRole);
  return ALLOWED_HIRE_ROLES[canonicalActor] || [];
};

export const canActorHireRole = (actorRole?: string | null, targetRole?: string | null): boolean => {
  const canonicalActor = normalizeHireRoleKey(actorRole);
  const canonicalTarget = normalizeHireRoleKey(targetRole);
  if (!canonicalActor || !canonicalTarget || canonicalTarget === 'owner') return false;
  if (canonicalActor === canonicalTarget) return false;
  return (ALLOWED_HIRE_ROLES[canonicalActor] || []).includes(canonicalTarget);
};

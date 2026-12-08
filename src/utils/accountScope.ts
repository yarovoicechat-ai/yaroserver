export const APP_ACCOUNT_ROLES = ['user', 'host', 'USER', 'HOST'] as const;

export const PANEL_ACCOUNT_ROLES = [
  'owner',
  'operator',
  'OPERATOR',
  'countryManager',
  'country-manager',
  'stateManager',
  'state-manager',
  'bdLeader',
  'bd-leader',
  'bdleader',
  'bd',
  'superAdmin',
  'super-admin',
  'superadmin',
  'admin',
  'ADMIN',
  'agency',
  'coinSeller',
  'seller',
  'coinseller',
  'customerSupport',
  'customer-service',
  'customersupport',
  'support',
] as const;

export const LOGIN_PANEL_ACCOUNT_ROLES = [
  ...PANEL_ACCOUNT_ROLES,
  'Owner',
  'Operator',
  'country_manager',
  'countrymanager',
  'Country Manager',
  'state_manager',
  'statemanager',
  'State Manager',
  'bd_leader',
  'BD Leader',
  'BD',
  'teamLeader',
  'team-leader',
  'team_leader',
  'teamleader',
  'Team Leader',
  'super_admin',
  'Super Admin',
  'Admin',
  'Agency',
  'coin-seller',
  'coin_seller',
  'Coin Seller',
  'customer-support',
  'customer_support',
  'customerService',
  'cs',
  'Customer Support',
] as const;

export const isAppRole = (role: string): boolean => {
  const r = (role || '').toLowerCase().replace(/[-_\s]/g, '');
  return r === 'user' || r === 'host';
};

export const isPanelRole = (role: string): boolean => {
  return PANEL_ACCOUNT_ROLES.includes(role as any);
};

// Role changes within a scope (user -> host, operator -> admin) keep one identity.
// A second scope receives its own userId, password and login sessions.
export const ACCOUNT_IDENTITY_INDEXES = (['email', 'phoneNumber'] as const).flatMap(field =>
  ([['app', APP_ACCOUNT_ROLES], ['panel', PANEL_ACCOUNT_ROLES]] as const).map(([scope, roles]) => ({
    key: { [field]: 1 } as Record<string, 1>,
    options: {
      name: `${field}_${scope}_unique`,
      unique: true,
      partialFilterExpression: { [field]: { $type: 'string', $gt: '' }, role: { $in: [...roles] } },
    },
  }))
);

export const getAccountRoleScope = (role: string): string[] =>
  isAppRole(role)
    ? [...APP_ACCOUNT_ROLES]
    : [...PANEL_ACCOUNT_ROLES];

export const anonymizeSoftDeletedUser = (user: any, suffix = Date.now()): void => {
  if (!user) return;
  const tag = `deleted_${String(user._id || user.userId || 'usr')}_${suffix}`;
  if (typeof user.email === 'string' && user.email.trim()) {
    user.email = `${tag}_${user.email.trim()}`;
  }
  if (typeof user.phoneNumber === 'string' && user.phoneNumber.trim()) {
    user.phoneNumber = `${tag}_${user.phoneNumber.trim()}`;
  }
};

export const buildScopedIdentityQuery = (
  role: string,
  email?: string | null,
  phoneNumber?: string | null
): Record<string, any> | null => {
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const normalizedPhone = typeof phoneNumber === 'string' ? phoneNumber.trim() : '';
  const orConditions: Record<string, string>[] = [];

  if (normalizedEmail) orConditions.push({ email: normalizedEmail });
  if (normalizedPhone) orConditions.push({ phoneNumber: normalizedPhone });
  if (orConditions.length === 0) return null;

  return {
    role: { $in: getAccountRoleScope(role) },
    $or: orConditions,
  };
};

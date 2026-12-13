export interface RoleDefinition {
  name: string;
  allowedRoutes: string[];
  allowedModules: string[];
  allowedActions: string[];
}

const SUPER_ADMIN_DENIED_ROUTES = [
  '/users',
  '/super-admins',
  '/country-managers',
  '/state-managers',
  '/operators',
  '/official-id-powers',
  '/bans',
  '/bans/id',
  '/bans/device',
  '/bans/users',
  '/bans/history',
  '/avatar-requests',
  '/bios',
  '/host-management',
  '/withdrawals',
  '/sellers',
  '/recharges',
  '/finance',
  '/app-releases',
  '/screen-security',
  '/tasks',
  '/settings',
  '/logs',
  '/owner',
  '/room-pk',
  '/video-access',
  '/live',
  '/events',
  '/messages',
  '/moderation',
  '/store',
  '/gifts',
];

const ADMIN_DENIED_ROUTES = [
  '/users',
  '/super-admins',
  '/country-managers',
  '/state-managers',
  '/operators',
  '/admins',
  '/admins/create',
  '/admins/request',
  '/official-id-powers',
  '/bans',
  '/bans/id',
  '/bans/device',
  '/bans/users',
  '/bans/history',
  '/avatar-requests',
  '/bios',
  '/host-management',
  '/withdrawals',
  '/sellers',
  '/recharges',
  '/finance',
  '/app-releases',
  '/screen-security',
  '/tasks',
  '/settings',
  '/logs',
  '/owner',
  '/room-pk',
  '/video-access',
  '/live',
  '/events',
  '/messages',
  '/moderation',
  '/store',
  '/gifts',
];

const OPERATOR_DENIED_ROUTES = [
  '/operators',
  '/organization',
  '/tasks',
  '/events',
  '/settings',
  '/security',

  '/ai',
  '/analytics/live-map',
  '/health',
  '/owner',
  '/finance/ledger',
  '/compliance',
  '/logs',
  '/api-center',
  '/sellers',
  '/deletions',
  '/messages',
  '/kyc',
  '/withdrawals',
  '/moderation',
];

const countryManagerPermissions: RoleDefinition = {
  name: 'Country Manager',
  allowedRoutes: [
    '/dashboard',
    '/profile',
    '/team',
    '/employees',
    '/state-managers',
    '/state-managers/create',
    '/state-managers/request',
    '/super-admins',
    '/super-admins/create',
    '/super-admins/request',
    '/admins',
    '/admins/create',
    '/admins/request',
    '/bd-leaders',
    '/bd-leaders/create',
    '/bd-leaders/request',
    '/bds',
    '/bds/create',
    '/bds/request',
    '/agencies',
    '/agencies/create',
    '/agencies/request',
    '/hosts',
    '/hosts/create',
    '/hosts/request',
    '/customer-support',
    '/customer-support/create',
    '/customer-support/request',
    '/recruitment',
    '/requests',
    '/referrals/links',
    '/reports',
  ],
  allowedModules: [
    'dashboard',
    'team',
    'employees',
    'recruitment',
    'requests',
    'stateManagers',
    'superAdmins',
    'admins',
    'bdLeaders',
    'bds',
    'agencies',
    'hosts',
    'customerSupport',
    'referrals',
    'Referrals',
  ],
  allowedActions: ['view', 'read', 'create', 'update', 'approve', 'reject', 'list'],
};

const stateManagerPermissions: RoleDefinition = {
  name: 'State Manager',
  allowedRoutes: [
    '/dashboard',
    '/profile',
    '/team',
    '/employees',
    '/super-admins',
    '/super-admins/create',
    '/super-admins/request',
    '/admins',
    '/admins/create',
    '/admins/request',
    '/bd-leaders',
    '/bd-leaders/create',
    '/bd-leaders/request',
    '/bds',
    '/bds/create',
    '/bds/request',
    '/agencies',
    '/agencies/create',
    '/agencies/request',
    '/hosts',
    '/hosts/create',
    '/hosts/request',
    '/customer-support',
    '/customer-support/create',
    '/customer-support/request',
    '/recruitment',
    '/requests',
    '/referrals/links',
    '/reports',
  ],
  allowedModules: [
    'dashboard',
    'team',
    'employees',
    'recruitment',
    'requests',
    'superAdmins',
    'admins',
    'bdLeaders',
    'bds',
    'agencies',
    'hosts',
    'customerSupport',
    'referrals',
    'Referrals',
  ],
  allowedActions: ['view', 'read', 'create', 'update', 'approve', 'reject', 'list'],
};

export const ROLE_PERMISSION_MATRIX: Record<string, RoleDefinition> = {
  countryManager: countryManagerPermissions,
  'country-manager': countryManagerPermissions,
  stateManager: stateManagerPermissions,
  'state-manager': stateManagerPermissions,
  owner: {
    name: 'Owner',
    allowedRoutes: ['*'],
    allowedModules: ['*'],
    allowedActions: ['*'],
  },

  operator: {
    name: 'Operator',
    allowedRoutes: [
      '/country-managers',
      '/state-managers',
      '/dashboard',
      '/users',
      '/recharges',
      '/recharges/user',
      '/recharges/seller',
      '/recharges/history',
      '/admins',
      '/admins/add',
      '/admins/create',
      '/admins/request',
      '/bans',
      '/bans/id',
      '/bans/device',
      '/bans/users',
      '/bans/history',
      '/ads',
      '/agencies',
      '/agencies/add',
      '/agencies/create',
      '/agencies/request',
      '/banners',
      '/live/rooms',
      '/cms',
      '/customer-support',
      '/customer-support/add',
      '/customer-support/create',
      '/customer-support/list',
      '/customer-support/request',
      '/employees',
      '/help-support',
      '/host-levels',
      '/host-management',
      '/hosts',
      '/hosts/add',
      '/hosts/create',
      '/avatar-requests',
      '/bios',
      '/hosts/request',
      '/moderation',
      '/profile',
      '/referrals',
      '/referrals/links',
      '/reports',
      '/rooms',
      '/super-admins',
      '/super-admins/create',
      '/super-admins/request',
      '/verification',
      '/verification/requests',
      '/vip',
    ],
    allowedModules: [
      'Dashboard',
      'Users',
      'Finance',
      'Recharge',
      'SuperAdmin',
      'Admin',
      'Agency',
      'Host',
      'CustomerSupport',
      'Verification',
      'Reports',
      'HelpSupport',
      'Settings',
      'Rooms',
      'Rooms',
      'Banner',
      'HostLevels',
      'VIP',
      'Moderation',
      'CMS',
      'Ads',
      'Employees',
      'Profile',
    ],
    allowedActions: [
      'view', 'create', 'edit', 'update', 'delete',
      'approve', 'reject', 'block', 'unblock', 'moderate',
      'changeLevel', 'export', 'import',
      'search', 'reply', 'manage',
      'View', 'Create', 'Edit', 'Update', 'Delete',
      'Approve', 'Reject', 'Block', 'Unblock', 'Moderate',
      'Export', 'Import', 'Search', 'Reply', 'Manage',
    ],
  },
  superAdmin: {
    name: 'Super Admin',
    allowedRoutes: [
      '/dashboard',
      '/team',
      '/employees',
      '/admins',
      '/admins/create',
      '/admins/request',
      '/bd-leaders',
      '/bd-leaders/create',
      '/bd-leaders/request',
      '/bds',
      '/bds/create',
      '/bds/request',
      '/agencies',
      '/agencies/create',
      '/agencies/request',
      '/hosts',
      '/hosts/create',
      '/hosts/request',
      '/customer-support',
      '/customer-support/create',
      '/customer-support/request',
      '/reports',
      '/help-support',
      '/referrals/links',
      '/recruitment',
      '/requests',
      '/profile',
    ],
    allowedModules: [
      'Dashboard',
      'Admin',
      'Agency',
      'Host',
      'CustomerSupport',
      'Verification',
      'Reports',
      'HelpSupport',
      'Settings',
      'Users',
      'Calls',
      'Rooms',
      'Notifications',
      'Profile',
    ],
    allowedActions: [
      'view',
      'create',
      'edit',
      'approve',
      'reject',
      'export',
      'changeLevel',
    ],
  },

  admin: {
    name: 'Admin',
    allowedRoutes: [
      '/dashboard',
      '/team',
      '/employees',
      '/bd-leaders',
      '/bd-leaders/create',
      '/bd-leaders/request',
      '/bds',
      '/bds/create',
      '/bds/request',
      '/agencies',
      '/agencies/create',
      '/agencies/request',
      '/hosts',
      '/hosts/create',
      '/hosts/request',
      '/customer-support',
      '/customer-support/create',
      '/customer-support/request',
      '/reports',
      '/help-support',
      '/referrals/links',
      '/recruitment',
      '/requests',
      '/profile',
    ],
    allowedModules: [
      'Dashboard',
      'Users',
      'Reports',
      'Settings',
      'Agency',
      'Host',
      'CustomerSupport',
      'HelpSupport',
      'Referrals',
      'Profile',
    ],
    allowedActions: [
      'view',
      'create',
      'edit',
      'approve',
      'reject',
      'export',
    ],
  },

  bdLeader: {
    name: 'BD Leader',
    allowedRoutes: [
      '/dashboard',
      '/profile',
      '/team',
      '/employees',
      '/bds',
      '/bds/create',
      '/bds/request',
      '/agencies',
      '/agencies/create',
      '/agencies/request',
      '/hosts',
      '/hosts/create',
      '/hosts/request',
      '/customer-support',
      '/customer-support/create',
      '/customer-support/request',
      '/referrals/links',
      '/requests',
    ],
    allowedModules: ['Dashboard', 'BD', 'Agency', 'Host', 'CustomerSupport', 'Referrals', 'Profile'],
    allowedActions: ['view', 'create', 'edit', 'approve', 'reject'],
  },

  bd: {
    name: 'BD',
    allowedRoutes: [
      '/dashboard',
      '/profile',
      '/team',
      '/employees',
      '/agencies',
      '/agencies/create',
      '/agencies/request',
      '/hosts',
      '/hosts/create',
      '/hosts/request',
      '/referrals/links',
      '/requests',
    ],
    allowedModules: ['Dashboard', 'Agency', 'Host', 'Referrals', 'Profile'],
    allowedActions: ['view', 'create', 'edit', 'approve', 'reject'],
  },

  agency: {
    name: 'Agency',
    allowedRoutes: [
      '/dashboard',
      '/team',
      '/hosts/create',
      '/hosts/request',
      '/hosts',
      '/my-hosts',
      '/requests',
      '/referrals/links',
      '/profile',
    ],
    allowedModules: [
      'Dashboard',
      'Users',
      'Settings',
      'Host',
      'Referrals',
      'Profile',
    ],
    allowedActions: [
      'view',
      'create',
      'edit',
      'export',
    ],
  },

  host: {
    name: 'Host',
    allowedRoutes: [], // Web Login Disabled (HTTP 403)
    allowedModules: [],
    allowedActions: [],
  },

  coinSeller: {
    name: 'Coin Seller',
    allowedRoutes: [
      '/dashboard',
      '/seller/wallet',
      '/wallet',
      '/recharges/user',
      '/recharges/seller',
      '/seller/transactions',
      '/transactions',
      '/seller/reports',
      '/reports',
      '/profile',
    ],
    allowedModules: [
      'Dashboard',
      'Wallet',
      'Recharge',
      'Transactions',
      'Reports',
      'Profile',
    ],
    allowedActions: [
      'view',
      'recharge',
      'export',
    ],
  },

  customerSupport: {
    name: 'Customer Support',
    allowedRoutes: [
      '/dashboard',
      '/help-support',
      '/support-tickets',
      '/reports',
      '/complaints',
      '/profile',
    ],
    allowedModules: [
      'Dashboard',
      'CustomerSupport',
      'UserSearch',
      'Complaints',
      'Reports',
      'Profile',
    ],
    allowedActions: [
      'view',
      'search',
      'reply',
      'export',
    ],
  },
};

export const normalizeRbacRole = (role?: string | null): string => {
  const compactRole = String(role || '').trim().toLowerCase().replace(/[-_\s]/g, '');
  if (!compactRole) return 'user';
  if (compactRole === 'owner') return 'owner';
  if (compactRole === 'operator') return 'operator';
  if (compactRole === 'countrymanager') return 'countryManager';
  if (compactRole === 'statemanager') return 'stateManager';
  if (compactRole === 'superadmin') return 'superAdmin';
  if (compactRole === 'admin') return 'admin';
  if (compactRole === 'bdleader') return 'bdLeader';
  if (compactRole === 'bd') return 'bd';
  if (compactRole === 'agency') return 'agency';
  if (compactRole === 'coinseller' || compactRole === 'seller') return 'coinSeller';
  if (compactRole === 'customersupport' || compactRole === 'customerservice' || compactRole === 'cs') return 'customerSupport';
  if (compactRole === 'host') return 'host';
  return String(role || 'user');
};

/**
 * Check if a route is allowed for a given role
 */
export const isRouteAllowed = (role: string, route: string): boolean => {
  const canonicalRole = normalizeRbacRole(role);
  const roleDef = ROLE_PERMISSION_MATRIX[canonicalRole] || ROLE_PERMISSION_MATRIX[role];
  if (!roleDef) return false;
  if (roleDef.allowedRoutes.includes('*')) return true;

  const path = route.split('?')[0].split('#')[0];
  if (path === '/finance/greedy-king' || path.startsWith('/finance/greedy-king/')) {
    return canonicalRole === 'owner' || canonicalRole === 'superAdmin';
  }
  if (path === '/official-id-powers' || path.startsWith('/official-id-powers/')) {
    return canonicalRole === 'owner';
  }
  if (path === '/bans' || path.startsWith('/bans/') || path === '/device-limits' || path.startsWith('/device-limits/')) {
    return canonicalRole === 'owner' || canonicalRole === 'operator';
  }
  if (path === '/team' || path.startsWith('/team/')) return ['owner', 'operator', 'countryManager', 'stateManager', 'superAdmin', 'admin', 'bdLeader', 'bd', 'agency', 'host'].includes(canonicalRole);

  if (canonicalRole !== 'owner' && (path === '/referrals' || path === '/referrals/user' || path.startsWith('/referrals/user/'))) {
    return false;
  }

  if (canonicalRole === 'superAdmin' && SUPER_ADMIN_DENIED_ROUTES.some(
    (denied) => path === denied || path.startsWith(`${denied}/`)
  )) {
    return false;
  }

  if (canonicalRole === 'admin' && ADMIN_DENIED_ROUTES.some(
    (denied) => path === denied || path.startsWith(`${denied}/`)
  )) {
    return false;
  }

  if (canonicalRole === 'operator' && OPERATOR_DENIED_ROUTES.some(
    (denied) => path === denied || path.startsWith(`${denied}/`)
  )) {
    return false;
  }

  return roleDef.allowedRoutes.some((allowed) => {
    if (allowed === path) return true;
    if (allowed.endsWith('/*') && path.startsWith(allowed.slice(0, -2))) return true;
    if (path.startsWith(allowed + '/')) return true;
    return false;
  });
};

/**
 * Check if an action is permitted for a role on a module
 */
export const hasPermission = (role: string, moduleName: string, actionName: string): boolean => {
  const canonicalRole = normalizeRbacRole(role);
  const roleDef = ROLE_PERMISSION_MATRIX[canonicalRole] || ROLE_PERMISSION_MATRIX[role];
  if (!roleDef) return false;
  if (roleDef.allowedActions.includes('*')) return true;

  const moduleMatch = roleDef.allowedModules.includes('*') || roleDef.allowedModules.includes(moduleName);
  const actionMatch = roleDef.allowedActions.includes(actionName) || roleDef.allowedActions.includes('manage');

  return moduleMatch && actionMatch;
};

export type Access = 'pending' | 'active' | 'blocked';

interface PlanUser {
  email: string;
  status?: string | null;
  proUntil?: Date | string | null;
  proSource?: string | null;
}

/** Доступ к приложению решает администратор; сам администратор — всегда с доступом. */
export function accessOf(admins: Set<string>, u: Pick<PlanUser, 'email' | 'status'>): Access {
  return admins.has(u.email) ? 'active' : u.status === 'active' || u.status === 'blocked' ? u.status : 'pending';
}

export function planOf(admins: Set<string>, u: Pick<PlanUser, 'email' | 'proUntil' | 'proSource'>) {
  const admin = admins.has(u.email);
  const until = u.proUntil ? new Date(u.proUntil) : null;
  return {
    pro: admin || (!!until && until.getTime() > Date.now()),
    until: admin ? null : (until?.toISOString() ?? null),
    source: admin ? 'admin' : (u.proSource ?? null),
    admin,
  };
}

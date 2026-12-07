export const NOT_DELIVERED_REASONS = {
  customer_unavailable: 'Customer unavailable',
  gate_locked: 'Gate locked',
  address_not_found: 'Address not found',
  missed_window: 'Missed delivery window',
};
// Reasons a rider may pick. "missed_window" is system-only.
export const RIDER_REASONS = ['customer_unavailable', 'gate_locked', 'address_not_found'];

export const MILESTONES = [
  { days: 7, rewardPaise: 2_000, label: '7-day streak' },
  { days: 30, rewardPaise: 10_000, label: '30-day streak' },
  { days: 90, rewardPaise: 30_000, label: '90-day streak' },
];

export const DEFAULT_SETTINGS = {
  cutoff_time: '20:00', // orders for tomorrow lock at this IST time tonight
  lockout_time: '07:00', // riders cannot mark Delivered after this IST time
  late_sync_grace_minutes: '180', // how long after lockout an offline-recorded delivery may still be accepted
  low_balance_days: '2',
};

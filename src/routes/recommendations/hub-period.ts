/** The spans of days "popular" is ranked over, as a client names them. */
export const HUB_PERIODS = ['7d', '30d', '90d', '365d'] as const;
export type HubPeriod = (typeof HUB_PERIODS)[number];

export const PERIOD_DAYS: Record<HubPeriod, number> = {
  '7d': 7,
  '30d': 30,
  '90d': 90,
  '365d': 365,
};

/** The period the hub's own shelf shows, and the one its "see all" opens on. */
export const HUB_POPULAR_PERIOD: HubPeriod = '30d';

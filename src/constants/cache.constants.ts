// Préfixes pour les clés de cache
export const CACHE_PREFIX = {
  PROJECT: 'project',
  CATEGORY: 'category',
  EDUCATIONAL_CATEGORY: 'educational_category',
  EDUCATIONAL_RESOURCE: 'educational_resource',
  READLIST: 'readlist',
  READLIST_ITEM: 'readlist_item',
  WALLETLIST: 'walletlist',
  LINK_PREVIEW: 'link_preview',
  WALLET: 'wallet',
  PUBLIC_GOOD: 'publicgood',
  LIQUIDATIONS: 'liquidations'
} as const;

// Durées de vie par défaut (en secondes)
export const CACHE_TTL = {
  SHORT: 60, // 1 minute
  MEDIUM: 300, // 5 minutes
  LONG: 3600 // 1 hour
} as const;

// Clés spécifiques
export const CACHE_KEYS = {
  EDUCATIONAL_CATEGORY_COUNTS: `${CACHE_PREFIX.EDUCATIONAL_CATEGORY}:counts:approved`,
  EDUCATIONAL_RESOURCE_BY_CATEGORY: (categoryId: number) => `${CACHE_PREFIX.EDUCATIONAL_RESOURCE}:category:${categoryId}`,
  EDUCATIONAL_RESOURCE_POPULAR: (limit: number) => `${CACHE_PREFIX.EDUCATIONAL_RESOURCE}:popular:${limit}`,
  READLIST: (id: number) => `${CACHE_PREFIX.READLIST}:${id}`,
  READLIST_BY_USER: (userId: number) => `${CACHE_PREFIX.READLIST}:user:${userId}`,
  READLIST_ITEMS_BY_LIST: (readListId: number) => `${CACHE_PREFIX.READLIST_ITEM}:list:${readListId}`,
  WALLETLIST: (id: number) => `${CACHE_PREFIX.WALLETLIST}:${id}`,
  WALLETLIST_BY_USER: (userId: number) => `${CACHE_PREFIX.WALLETLIST}:user:${userId}`,
  // Historical stats
  HISTORICAL_STATS: (period: string, coin?: string) => `${CACHE_PREFIX.LIQUIDATIONS}:historical:stats:${period}${coin ? `:${coin}` : ''}`,
  // Historical chart (time-series buckets)
  HISTORICAL_CHART: (period: string, coin?: string) => `${CACHE_PREFIX.LIQUIDATIONS}:historical:chart:${period}${coin ? `:${coin}` : ''}`
} as const;
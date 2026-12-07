import { BasePagination } from './common.types';

// Types pour les données de portfolio
export interface VaultPortfolioData {
  accountValueHistory: [number, string][];
  pnlHistory: [number, string][];
  vlm: string;
}

// Types pour les relations et états
export interface VaultRelationship {
  type?: 'parent' | 'child';
  data?: {
    childAddresses?: string[];
    parentAddress?: string;
    relationshipType?: 'parent' | 'child' | 'sibling';
  };
}

export interface FollowerState {
  isFollowing: boolean;
  canFollow: boolean;
  canUnfollow: boolean;
  pendingWithdrawal: boolean;
  withdrawalAmount?: string;
  withdrawalTime?: number;
}

// Types pour les followers
export interface VaultFollower {
  user: string;
  vaultEquity: string;
  pnl: string;
  allTimePnl: string;
  daysFollowing: number;
  vaultEntryTime: number;
  lockupUntil: number;
}

// Types pour les détails du vault
export interface VaultDetails {
  name: string;
  vaultAddress: string;
  leader: string;
  description: string;
  portfolio: [string, VaultPortfolioData][];
  apr: number;
  followerState: FollowerState;
  leaderFraction: number;
  leaderCommission: number;
  followers: VaultFollower[];
  maxDistributable: number;
  maxWithdrawable: number;
  isClosed: boolean;
  relationship: VaultRelationship;
  allowDeposits: boolean;
  alwaysCloseOnWithdraw: boolean;
}

// Types pour la liste des vaults
export interface VaultSummary {
  name: string;
  vaultAddress: string;
  leader: string;
  tvl: string;
  isClosed: boolean;
  relationship: VaultRelationship;
  createTimeMillis: number;
}

export interface VaultData {
  summary: VaultSummary;
  apr: number;
}

export interface VaultsResponse {
  success: boolean;
  data: VaultData[];
  pagination: BasePagination & {
    totalTvl: number;
    vaultsNumber: number;
  };
}

export interface VaultQueryParams {
  sortBy?: 'apr' | 'tvl' | 'createTime';
  sortOrder?: 'asc' | 'desc';
  limit?: number;
  page?: number;
  name?: string;
  leader?: string;
  /** Filter by status: true = closed only, false = open only. */
  isClosed?: boolean;
  /** Opt-in: read the cache that retains closed vaults. Default false = open-only. */
  includeClosed?: boolean;
} 
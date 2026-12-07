export interface WalletResponse {
  id: number;
  address: string;
  addedAt: Date;
}

export interface UserWalletResponse {
  id: number;
  userId: number;
  walletId: number;
  name?: string;
  addedAt: Date;
  Wallet: WalletResponse;
}

export interface WalletCreateInput {
  address: string;
}

export interface WalletUpdateInput {
  // Aucun champ à mettre à jour dans la table Wallet
}

export interface WalletQueryParams {
  page?: number;
  limit?: number;
  sort?: string;
  order?: 'asc' | 'desc';
  search?: string;
  userId?: number;
}


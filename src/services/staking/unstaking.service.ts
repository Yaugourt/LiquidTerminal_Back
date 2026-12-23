import { UnstakingQueueRawData, UnstakingQueueInfo, PaginationParams } from '../../types/staking.types';
import { PaginatedResponse } from '../../types/common.types';
import { HypurrscanUnstakingClient } from '../../clients/hypurrscan/unstaking.client';
import { redisService } from '../../core/redis.service';
import { ValidatorError } from '../../errors/staking.errors';
import { logDeduplicator } from '../../utils/logDeduplicator';

export class UnstakingService {
  private static instance: UnstakingService;
  private readonly unstakingClient: HypurrscanUnstakingClient;
  private readonly UPDATE_CHANNEL = 'hypurrscan:unstaking:updated';
  private lastUpdate: number = 0;

  // HYPE utilise 8 décimales (10^8)
  private static readonly HYPE_DECIMALS = 8;
  private static readonly WEI_DIVISOR = Math.pow(10, UnstakingService.HYPE_DECIMALS);
  
  // Pagination par défaut
  private static readonly DEFAULT_PAGE = 1;
  private static readonly DEFAULT_LIMIT = 50;
  private static readonly MAX_LIMIT = 200;

  private constructor() {
    this.unstakingClient = HypurrscanUnstakingClient.getInstance();
    this.setupSubscriptions();
  }

  private setupSubscriptions(): void {
    redisService.subscribe(this.UPDATE_CHANNEL, async (message) => {
      try {
        const { type, timestamp } = JSON.parse(message);
        if (type === 'DATA_UPDATED') {
          this.lastUpdate = timestamp;
          logDeduplicator.info('Unstaking queue data updated', { timestamp });
        }
      } catch (error) {
        logDeduplicator.error('Error processing unstaking cache update:', { 
          error: error instanceof Error ? error.message : String(error) 
        });
      }
    });
  }

  public static getInstance(): UnstakingService {
    if (!UnstakingService.instance) {
      UnstakingService.instance = new UnstakingService();
    }
    return UnstakingService.instance;
  }

  /**
   * Convertit les wei en HYPE (divise par 10^8)
   */
  private weiToHype(wei: number): number {
    return wei / UnstakingService.WEI_DIVISOR;
  }

  /**
   * Convertit un timestamp en string ISO
   */
  private timestampToISOString(timestamp: number): string {
    return new Date(timestamp).toISOString();
  }

  /**
   * Formate les données brutes en données lisibles
   */
  private formatUnstakingData(rawData: UnstakingQueueRawData[]): UnstakingQueueInfo[] {
    return rawData
      .map(item => ({
        time: this.timestampToISOString(item.time),
        user: item.user,
        amount: this.weiToHype(item.wei)
      }))
      .sort((a, b) => new Date(b.time).getTime() - new Date(a.time).getTime()); // Trier par date décroissante
  }

  /**
   * Applique la pagination aux données
   */
  private paginateData<T>(data: T[], page: number, limit: number): PaginatedResponse<T> {
    const totalItems = data.length;
    const totalPages = Math.ceil(totalItems / limit);
    const startIndex = (page - 1) * limit;
    const endIndex = startIndex + limit;
    const paginatedData = data.slice(startIndex, endIndex);

    return {
      data: paginatedData,
      pagination: {
        page,
        totalPages,
        total: totalItems,
        limit,
        hasNext: page < totalPages,
        hasPrevious: page > 1
      }
    };
  }

  /**
   * Récupère toutes les données de la queue de unstaking formatées avec pagination
   */
  public async getUnstakingQueue(params: PaginationParams = {}): Promise<PaginatedResponse<UnstakingQueueInfo>> {
    try {
      const page = Math.max(1, params.page || UnstakingService.DEFAULT_PAGE);
      const limit = Math.min(
        UnstakingService.MAX_LIMIT, 
        Math.max(1, params.limit || UnstakingService.DEFAULT_LIMIT)
      );

      const rawUnstaking = await this.unstakingClient.getUnstakingQueue();
      const formattedUnstaking = this.formatUnstakingData(rawUnstaking);
      const paginatedResult = this.paginateData(formattedUnstaking, page, limit);

      logDeduplicator.info('Unstaking queue retrieved and formatted successfully', { 
        totalCount: rawUnstaking.length,
        formattedCount: formattedUnstaking.length,
        page,
        limit,
        totalPages: paginatedResult.pagination.totalPages,
        lastUpdate: this.lastUpdate
      });

      return paginatedResult;
    } catch (error) {
      logDeduplicator.error('Error fetching and formatting unstaking queue:', { 
        error: error instanceof Error ? error.message : String(error) 
      });
      throw new ValidatorError('Failed to fetch unstaking queue data');
    }
  }

  /** The whole queue as its poller keeps it, and when it was last read (0: not announced to this process yet). */
  public async getWholeQueue(): Promise<{ readAt: number; rows: UnstakingQueueRawData[] }> {
    const readAt = this.lastUpdate;
    return { readAt, rows: readAt > 0 ? await this.unstakingClient.getUnstakingQueue() : [] };
  }

  /**
   * Récupère les statistiques d'unstaking par jour
   */
  public async getUnstakingStats(): Promise<{
    dailyStats: {
      date: string;
      totalTokens: number;
      transactionCount: number;
      uniqueUsers: number;
    }[];
    totalStats: {
      totalTokens: number;
      totalTransactions: number;
      totalUniqueUsers: number;
      averageTokensPerDay: number;
      averageTransactionsPerDay: number;
    };
    upcomingUnstaking: {
      nextHour: {
        totalTokens: number;
        transactionCount: number;
        uniqueUsers: number;
      };
      next24Hours: {
        totalTokens: number;
        transactionCount: number;
        uniqueUsers: number;
      };
      next7Days: {
        totalTokens: number;
        transactionCount: number;
        uniqueUsers: number;
      };
    };
    lastUpdate: number;
  }> {
    try {
      const rawUnstaking = await this.unstakingClient.getUnstakingQueue();
      
      // Calculer les timestamps pour les périodes futures
      const now = Date.now();
      const nextHour = now + (60 * 60 * 1000); // +1 heure
      const next24Hours = now + (24 * 60 * 60 * 1000); // +24 heures
      const next7Days = now + (7 * 24 * 60 * 60 * 1000); // +7 jours

      // Filtrer les données pour les périodes futures (time = moment de déblocage)
      const nextHourData = rawUnstaking.filter(item => item.time >= now && item.time <= nextHour);
      const next24HoursData = rawUnstaking.filter(item => item.time >= now && item.time <= next24Hours);
      const next7DaysData = rawUnstaking.filter(item => item.time >= now && item.time <= next7Days);

      // Calculer les stats pour chaque période
      const calculatePeriodStats = (data: UnstakingQueueRawData[]) => {
        const totalTokens = data.reduce((sum, item) => sum + this.weiToHype(item.wei), 0);
        const transactionCount = data.length;
        const uniqueUsers = new Set(data.map(item => item.user)).size;
        
        return {
          totalTokens: Math.round(totalTokens * 100) / 100,
          transactionCount,
          uniqueUsers
        };
      };

      const upcomingUnstaking = {
        nextHour: calculatePeriodStats(nextHourData),
        next24Hours: calculatePeriodStats(next24HoursData),
        next7Days: calculatePeriodStats(next7DaysData)
      };

      // Grouper par jour (code existant)
      const dailyGroups = new Map<string, {
        totalTokens: number;
        transactions: UnstakingQueueRawData[];
        users: Set<string>;
      }>();

      rawUnstaking.forEach(item => {
        const date = new Date(item.time).toISOString().split('T')[0]; // Format YYYY-MM-DD
        
        if (!dailyGroups.has(date)) {
          dailyGroups.set(date, {
            totalTokens: 0,
            transactions: [],
            users: new Set()
          });
        }
        
        const dayData = dailyGroups.get(date)!;
        dayData.totalTokens += this.weiToHype(item.wei);
        dayData.transactions.push(item);
        dayData.users.add(item.user);
      });

      // Convertir en array et trier par date
      const dailyStats = Array.from(dailyGroups.entries())
        .map(([date, data]) => ({
          date,
          totalTokens: Math.round(data.totalTokens * 100) / 100, // Arrondir à 2 décimales
          transactionCount: data.transactions.length,
          uniqueUsers: data.users.size
        }))
        .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

      // Calculer les statistiques totales
      const totalTokens = dailyStats.reduce((sum, day) => sum + day.totalTokens, 0);
      const totalTransactions = dailyStats.reduce((sum, day) => sum + day.transactionCount, 0);
      const allUsers = new Set(rawUnstaking.map(item => item.user));
      const totalUniqueUsers = allUsers.size;
      
      const daysCount = dailyStats.length || 1;
      const averageTokensPerDay = Math.round((totalTokens / daysCount) * 100) / 100;
      const averageTransactionsPerDay = Math.round((totalTransactions / daysCount) * 100) / 100;

      logDeduplicator.info('Unstaking stats calculated successfully', {
        totalDays: daysCount,
        totalTokens,
        totalTransactions,
        totalUniqueUsers,
        upcomingNextHour: upcomingUnstaking.nextHour.totalTokens,
        upcomingNext24h: upcomingUnstaking.next24Hours.totalTokens,
        upcomingNext7d: upcomingUnstaking.next7Days.totalTokens,
        lastUpdate: this.lastUpdate
      });

      return {
        dailyStats,
        totalStats: {
          totalTokens: Math.round(totalTokens * 100) / 100,
          totalTransactions,
          totalUniqueUsers,
          averageTokensPerDay,
          averageTransactionsPerDay
        },
        upcomingUnstaking,
        lastUpdate: this.lastUpdate
      };
    } catch (error) {
      logDeduplicator.error('Error calculating unstaking stats:', { 
        error: error instanceof Error ? error.message : String(error) 
      });
      throw new ValidatorError('Failed to calculate unstaking stats');
    }
  }

  /**
   * Démarre le polling du client
   */
  public startPolling(): void {
    this.unstakingClient.startPolling();
  }

  /**
   * Arrête le polling du client
   */
  public stopPolling(): void {
    this.unstakingClient.stopPolling();
  }
} 
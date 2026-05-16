// import { Token } from './fastScanner';
import { config } from './config';
import { getAvailableTokens } from '../1-get-tokens'
import { TokenResponse } from '@defuse-protocol/one-click-sdk-typescript';

export class TokenManager {
  private allTokensCache: TokenResponse[] | null = null;
  private cacheTime = 0;
  private ttl = 3600000;

  async getAllTokens(): Promise<TokenResponse[]> {
    if (this.allTokensCache && Date.now() - this.cacheTime < this.ttl) {
      return this.allTokensCache;
    }
    const tokens = await getAvailableTokens();
    this.allTokensCache = tokens;
    this.cacheTime = Date.now();
    return tokens;
  }

  async getStableToken(): Promise<TokenResponse> {
    const tokens = await this.getAllTokens();
    const stable = tokens.find(t => t.assetId === config.stableToken.assetId);
    if (!stable) throw new Error(`Стейблкоин ${config.stableToken.assetId} не найден`);
    return stable;
  }

  async getAllWorkingTokens(): Promise<TokenResponse[]> {
    const all = await this.getAllTokens();
    const stable = await this.getStableToken();
    const filtered = all.filter(t =>
      // !config.filters.excludeSymbols.includes(t.symbol) &&
      config.allowedBlockchains.includes(t.blockchain) &&
      t.assetId !== stable.assetId
    );
    // Ограничиваем количество токенов для генерации пар
    const limited = filtered.slice(0, config.scan.maxWorkingTokens);
    console.log(`📋 Всего доступно рабочих токенов: ${filtered.length}, для сканирования взято: ${limited.length}`);
    return limited;
  }
}

export const tokenManager = new TokenManager();
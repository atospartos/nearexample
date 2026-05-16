import { Token } from './fastScanner';
import { getQuote } from '../2-get-quote';
import { config } from './config';
import fs from 'fs';
import path from 'path';
import { TokenResponse } from '@defuse-protocol/one-click-sdk-typescript';

const senderAddress = process.env.SENDER_NEAR_ACCOUNT as string;
const recipientAddress = 'b817fd571bfb3272bafc2961f92c947d7ed63a4f23758ee23d00d60190440b4b';

export class RateCache {
  private cache = new Map<string, number>(); // key = `${fromAssetId}|${toAssetId}`
  private lastUpdate = 0;
  private cachePath: string;

  constructor() {
    this.cachePath = path.join(process.cwd(), 'storage', 'rate_cache.json');
    this.load();
  }

  async ensureFresh(allTokens: TokenResponse[], testAmountUSD: number): Promise<void> {
    if (Date.now() - this.lastUpdate < config.scan.rateCacheTTL && this.cache.size > 0) {
      console.log(`📦 Используем кэш коэффициентов (${this.cache.size} записей)`);
      return;
    }
    await this.build(allTokens, testAmountUSD);
  }

  private async build(tokens: TokenResponse[], testAmountUSD: number): Promise<void> {
    console.log(`🚀 Строим кэш для ${tokens.length} токенов (всего пар ${tokens.length * (tokens.length - 1)})...`);
    const start = Date.now();

    const pairs: { from: TokenResponse; to: TokenResponse }[] = [];
    for (const from of tokens) {
      for (const to of tokens) {
        if (from.assetId === to.assetId) continue;
        pairs.push({ from, to });
      }
    }

    const concurrency = 50;
    const results: { key: string; rate: number }[] = [];
    const queue = [...pairs];
    let completed = 0;

    const worker = async () => {
      while (queue.length) {
        const { from, to } = queue.shift()!;
        try {
          const amountIn = this.amountToSend(testAmountUSD, from.price, from.decimals);
          const quote = await getQuote(
            true,
            senderAddress,
            recipientAddress,
            from.assetId,
            to.assetId,
            amountIn,
          );
          if (quote.quote?.amountOutUsd) {
            const outUsd = parseFloat(quote.quote.amountOutUsd);
            const rate = outUsd / testAmountUSD;
            results.push({ key: `${from.assetId}|${to.assetId}`, rate });
          }
        } catch (err) { /* пропускаем пары без ликвидности */ }
        completed++;
        if (completed % 500 === 0) console.log(`   Прогресс пар: ${completed}/${pairs.length}`);
      }
    };

    const workers = Array(concurrency).fill(null).map(() => worker());
    await Promise.all(workers);

    this.cache.clear();
    for (const { key, rate } of results) this.cache.set(key, rate);
    this.lastUpdate = Date.now();
    this.save();
    console.log(`✅ Кэш построен за ${(Date.now() - start) / 1000} сек. Записей: ${this.cache.size}`);
  }

  getRate(fromAssetId: string, toAssetId: string): number | undefined {
    return this.cache.get(`${fromAssetId}|${toAssetId}`);
  }

  private amountToSend(usd: number, price: number, decimals: number): string {
    return Math.floor((usd / price) * 10 ** decimals).toString();
  }

  private getAddress(): string {
    return config.addresses.near;
  }

  private save() {
    const data = { timestamp: this.lastUpdate, entries: Object.fromEntries(this.cache) };
    fs.writeFileSync(this.cachePath, JSON.stringify(data, null, 2));
  }

  // в services/rateCache.ts
async rateCacheLoad(): Promise<void> {
  try {
    const data = JSON.parse(fs.readFileSync(this.cachePath, 'utf-8'));
    this.cache = new Map(Object.entries(data.entries));
    this.lastUpdate = data.timestamp;
    console.log(`📂 Кэш загружен из файла (${this.cache.size} записей, от ${new Date(this.lastUpdate).toISOString()})`);
  } catch (e) {
    console.log('Файл кэша не найден или повреждён, будет создан новый');
  }
}

  private load() {
    try {
      if (fs.existsSync(this.cachePath)) {
        const { timestamp, entries } = JSON.parse(fs.readFileSync(this.cachePath, 'utf-8'));
        this.cache = new Map(Object.entries(entries));
        this.lastUpdate = timestamp;
        console.log(`📂 Загружен кэш из файла (${this.cache.size} записей)`);
      }
    } catch (e) { /* ignore */ }
  }
}
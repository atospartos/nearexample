import fs from 'fs';
import { ApiError } from '@defuse-protocol/one-click-sdk-typescript';
import 'dotenv/config';
import { NEAR } from 'near-api-js/tokens';
import { getQuote } from './2-get-quote';
import { sendTokens } from './3-send-deposit';
import { submitTxHash } from './4-submit-tx-hash-OPTIONAL';
import { pollStatusUntilSuccess } from './5-check-status-OPTIONAL';
import { displaySwapCostTable } from './utils';

interface StoredTokenInfo {
  symbol: string;
  assetId: string;
  blockchain: string;
  decimals: number;
}

interface ScannedRoute {
  id: string;
  pathStr: string;
  profitPercent: number;
  testAmountUSD: number;
  tokensInfo: StoredTokenInfo[];
}

// Example Swap Configuration
const PROFIT_TOLERANCE = parseFloat(process.env.PROFIT_TOLERANCE || '0.8');
const LOOP_INTERVAL_MS = parseInt(process.env.LOOP_INTERVAL_MS || '15000', 10);
const STORAGE_FILE = './storage/profitable_cycles.json';
const isTest = false; // keep set to false for actual execution
const senderAddress = process.env.SENDER_NEAR_ACCOUNT as string;
const recipientAddress = 'b817fd571bfb3272bafc2961f92c947d7ed63a4f23758ee23d00d60190440b4b'; // Token swap recipient address on Arbitrum
const amount = '10000000'; // amount in smallest unit of the input or output token depending on `swapType`

async function fullSwap() {
  try {
    console.log('Starting NEAR Intents full swap process w/ 1-Click API...\n');

    if (!fs.existsSync(STORAGE_FILE)) {
      console.log(`Storage file not found: ${STORAGE_FILE}, waiting...`);
      throw Error
    }
    const content = fs.readFileSync(STORAGE_FILE, 'utf-8').trim();
    if (!content) {
      console.log('Storage file empty, waiting...');
      throw Error
    }
    let routes: ScannedRoute[];
    try {
      routes = JSON.parse(content) as ScannedRoute[];
    } catch (err) {
      console.error('Invalid JSON, waiting...');
      throw Error
    }
    if (routes.length === 0) {
      console.log('No profitable routes, waiting...');
      throw Error
    }

    // 2. Перепроверяем каждый маршрут через dry-run
    const validRoutes: ScannedRoute[] = [];

    for (const route of routes) {
      let currentAmountRaw: string | null = null;
      let firstDecimals: number | null = null;
      let firstPrice: number | null = null;
      let success = true;

      for (let i = 0; i < route.tokensInfo.length; i++) {
        const from = route.tokensInfo[i];
        const to = route.tokensInfo[(i + 1) % route.tokensInfo.length];
        if (currentAmountRaw === null) {
          const dummyQuote = await getQuote(
            isTest,
            senderAddress,
            recipientAddress,
            from.assetId,
            to.assetId,
            amount,
          );
          if (!dummyQuote.quote) throw new Error('Cannot get dummy quote');
          const amountInUsd = parseFloat(dummyQuote.quote.amountInUsd);
          const amountInFormatted = parseFloat(dummyQuote.quote.amountInFormatted);
          firstPrice = amountInUsd / amountInFormatted;
          firstDecimals = from.decimals;
          currentAmountRaw = ((route.testAmountUSD / firstPrice) * Math.pow(10, firstDecimals)).toFixed(0);
        }

        try {
          const quote = await getQuote(
            isTest,
            senderAddress,
            recipientAddress,
            from.assetId,
            to.assetId,
            currentAmountRaw
          );
          if (!quote.quote?.amountOut) throw new Error('No amountOut');
          currentAmountRaw = quote.quote.amountOut;
        } catch (err) {
          console.error(`  ❌ Dry-run failed at ${from.symbol}->${to.symbol}: ${err}`);
          success = false;
          break;
        }
      }

      if (!success) {
        console.log(`  ❌ Route removed (dry-run error)`);
        continue;
      }

      // Вычисляем реальную прибыль
      if (firstPrice === null || firstDecimals === null) continue;
      const finalAmountNum = parseFloat(currentAmountRaw!) / Math.pow(10, firstDecimals);
      const finalUSD = finalAmountNum * firstPrice;
      const realProfit = ((finalUSD - route.testAmountUSD) / route.testAmountUSD) * 100;

      console.log(`  Real profit: ${realProfit.toFixed(4)}% (claimed ${route.profitPercent.toFixed(4)}%)`);
      if (realProfit < route.profitPercent * PROFIT_TOLERANCE) {
        console.log(`  ❌ Profit too low (below ${PROFIT_TOLERANCE * 100}% of claimed), removing`);
        continue;
      }
      console.log(`  ✅ Route accepted`);
      validRoutes.push(route);
    }

    // Обновляем файл, удаляя непроходные маршруты
    // if (validRoutes.length !== routes.length) {
    //   fs.writeFileSync(STORAGE_FILE, JSON.stringify(validRoutes, null, 2));
    //   console.log(`\n🗑️ Removed ${routes.length - validRoutes.length} invalid routes, ${validRoutes.length} remain`);
    // }

    if (validRoutes.length === 0) {
      console.log('No valid routes...');
      throw Error;
    }

    // Выбираем лучший маршрут
    validRoutes.sort((a, b) => b.profitPercent - a.profitPercent);
    const best = validRoutes[0];
    console.log(`\n📈 Best route after filtering: ${best.pathStr} (profit ${best.profitPercent.toFixed(4)}%)`);

    await new Promise(r => setTimeout(r, LOOP_INTERVAL_MS));
  } catch (err) {
    console.error('Unexpected error:', err);
    await new Promise(r => setTimeout(r, LOOP_INTERVAL_MS));
  }
}


fullSwap().catch(console.error);
import fs from 'fs';
import {
  authIdentity,
  AuthMethod,
  messageFactory,
  solverRelay,
} from '@defuse-protocol/internal-utils';
import {
  OneClickService,
  QuoteRequest,
  QuoteResponse,
  OpenAPI
} from '@defuse-protocol/one-click-sdk-typescript';
import { base64 } from '@scure/base';
import { Account } from 'near-api-js';
import { fileURLToPath } from 'node:url';
import { parseUnits, formatUnits } from 'viem';
import { getTokenById, Token } from './get-tokens-list';
import { intentsSdk } from './utils/config';
import { getNearIntentsSigner } from './utils/near-config';

OpenAPI.BASE = 'https://1click.chaindefuser.com';
OpenAPI.TOKEN = process.env.JWT_TOKEN;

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

/**
 * Request a swap quote from the 1-Click API.
 * All addresses are set to INTENTS — tokens move within the intents ledger, not on external chains.
 */
export const getSwapQuote = async ({
  originAsset,
  destinationAsset,
  amountIn,
}: {
  originAsset: Token;
  destinationAsset: Token;
  amountIn: string;
}) => {
  const { authIdentifier } = await getNearIntentsSigner();

  // Set a generous deadline for the quote (20 minutes)
  const deadline = new Date();
  deadline.setSeconds(deadline.getSeconds() + 60 * 20);

  const quoteResponse = await OneClickService.getQuote({
    deadline: deadline.toISOString(), // Quote expires after this time
    recipient: authIdentifier, // Swapped tokens go back to your intents account
    recipientType: QuoteRequest.recipientType.INTENTS, // Recipient is inside intents (not external chain)
    refundTo: authIdentifier, // If swap fails, refund to your intents account
    refundType: QuoteRequest.refundType.INTENTS, // Refund stays inside intents
    depositType: QuoteRequest.depositType.INTENTS, // Source tokens are already inside intents
    dry: false, // Live quote (not a dry run)
    slippageTolerance: 100, // Max slippage: 100 basis points = 1.00%
    swapType: QuoteRequest.swapType.EXACT_INPUT, // Fixed input amount, output varies
    originAsset: originAsset.assetId, // Source token asset ID
    destinationAsset: destinationAsset.assetId, // Destination token asset ID
    amount: amountIn, // Amount in smallest unit of the source token
  });
  return quoteResponse;
};

export const submitSwap = async ({
  quote,
  account,
  authIdentifier,
  authMethod,
}: {
  quote: QuoteResponse;
  account: Account;
  authIdentifier: string;
  authMethod: AuthMethod;
}) => {
  try {
    // Get a unique nonce and deadline from the intent builder
    // The nonce prevents replay attacks; the deadline ensures the intent expires
    const { nonce, deadline } = await intentsSdk
      .intentBuilder()
      .setDeadline(new Date(quote.quote.deadline ?? ''))
      .build();

    const tokenInAssetId = quote.quoteRequest.originAsset;

    // Derive the intents-internal signer ID from the NEAR account
    const signerId = authIdentity.authHandleToIntentsUserId(
      authIdentifier,
      authMethod,
    );

    // Build the inner-transfer message — this authorizes the intents contract
    // to move your tokens from your account to the solver's deposit address
    const innerMessage = messageFactory.makeInnerTransferMessage({
      tokenDeltas: [[tokenInAssetId, BigInt(quote.quoteRequest.amount)]], // [token, amount] pairs to transfer
      signerId, // Your intents-internal account ID
      deadlineTimestamp: Date.parse(deadline), // Intent expiration (milliseconds)
      receiverId: quote.quote.depositAddress as string, // Solver's deposit address (from quote)
      memo: undefined, // Optional memo
    });

    // Wrap the inner message into the NEP-413 format that NEAR wallets can sign
    const walletMessage = messageFactory.makeSwapMessage({
      innerMessage,
      nonce: base64.decode(nonce), // Unique nonce as raw bytes
    });

    // Sign with the NEAR wallet using NEP-413 (off-chain message signing standard)
    // NEP-413 includes: message, nonce, recipient — all verified by the intents contract
    const signatureIntent = await account.signNep413Message({
      message: walletMessage.NEP413.message, // The human-readable message to sign
      nonce: walletMessage.NEP413.nonce, // Unique nonce (prevents replay)
      recipient: walletMessage.NEP413.recipient, // Intended recipient contract (intents.near)
    });

    // Publish the signed intent to the solver relay network
    // Solvers see your order and compete to fill it at the best price
    const publishResult = await solverRelay.publishIntent(
      {
        type: 'NEP413', // Signature type — tells the verifier to use NEP-413 validation
        signatureData: {
          accountId: signatureIntent.accountId, // Your NEAR account ID
          publicKey: signatureIntent.publicKey.toString(), // Public key that signed (ed25519:...)
          signature: base64.encode(signatureIntent.signature), // Base64-encoded ed25519 signature
        },
        signedData: walletMessage.NEP413, // The NEP-413 payload that was signed
      },
      { userAddress: authIdentifier, userChainType: authMethod }, // Your identity for the solver
      [], // Additional solver hints (empty = use defaults)
    );
    if (publishResult.isErr()) {
      throw new Error(publishResult.unwrapErr().message);
    }

    // Wait for a solver to fill the order and the intent to settle on-chain
    const { hash } = await intentsSdk.waitForIntentSettlement({
      intentHash: publishResult.unwrap(),
    });

    // Notify the 1-Click API about the settlement (for tracking/analytics)
    const depositResponse = await OneClickService.submitDepositTx({
      txHash: hash,
      depositAddress: quote.quote.depositAddress as string,
    });
    return {
      depositResponse,
      txHash: hash,
    };
  } catch (error) {
    console.error('Error submitting one click quote:', error);
    throw error;
  }
};

// ── Новая main: читает маршруты из storage/profitable_cycles.json и исполняет их циклически ──
const STORAGE_FILE = './storage/profitable_cycles.json';
const DRY_RUN = process.argv.includes('--dry-run') || process.env.DRY_RUN_ONLY === 'true';
const LOOP_INTERVAL_MS = parseInt(process.env.LOOP_INTERVAL_MS || '15000', 10);

async function loadFullTokens(tokensInfo: StoredTokenInfo[]): Promise<Token[]> {
  const fullTokens: Token[] = [];
  for (const info of tokensInfo) {
    const token = await getTokenById({ intents_token_id: info.assetId });
    if (!token) throw new Error(`Token not found: ${info.assetId}`);
    fullTokens.push(token);
  }
  return fullTokens;
}

async function main() {
  console.log(`🚀 Executor started (DRY_RUN=${DRY_RUN})`);

  while (true) {
    try {
      // 1. Проверяем наличие файла с маршрутами
      if (!fs.existsSync(STORAGE_FILE)) {
        console.log(`Storage file not found: ${STORAGE_FILE}, waiting...`);
        await new Promise(r => setTimeout(r, LOOP_INTERVAL_MS));
        continue;
      }

      const content = fs.readFileSync(STORAGE_FILE, 'utf-8').trim();
      if (!content) {
        console.log('Storage file empty, waiting...');
        await new Promise(r => setTimeout(r, LOOP_INTERVAL_MS));
        continue;
      }

      let routes: ScannedRoute[];
      try {
        routes = JSON.parse(content);
      } catch (err) {
        console.error('Failed to parse JSON, skipping file:', err);
        await new Promise(r => setTimeout(r, LOOP_INTERVAL_MS));
        continue;
      }

      if (routes.length === 0) {
        console.log('No profitable routes, waiting...');
        await new Promise(r => setTimeout(r, LOOP_INTERVAL_MS));
        continue;
      }

      // 2. Выбираем самый прибыльный маршрут
      const best = routes.sort((a, b) => b.profitPercent - a.profitPercent)[0];
      console.log(`\n📈 Best route: ${best.pathStr} (profit ${best.profitPercent.toFixed(4)}%)`);

      let fullTokens: Token[];
      try {
        fullTokens = await loadFullTokens(best.tokensInfo);
      } catch (err) {
        console.error(`Failed to load tokens for route ${best.id}: ${err}`);
        const remaining = routes.filter(r => r.id !== best.id);
        fs.writeFileSync(STORAGE_FILE, JSON.stringify(remaining, null, 2));
        continue;
      }

      const firstToken = fullTokens[0];
      let currentAmount = parseUnits(best.testAmountUSD.toString(), firstToken.decimals);
      const steps = best.tokensInfo.length;
      let routeSuccess = true;

      // 3. Последовательно исполняем свопы
      for (let stepIdx = 0; stepIdx < steps; stepIdx++) {
        const from = fullTokens[stepIdx];
        const to = fullTokens[(stepIdx + 1) % steps];

        if (from.assetId === to.assetId) {
          console.log(`Step ${stepIdx+1}/${steps}: ${from.symbol} -> ${to.symbol} (self-swap, skipping)`);
          continue;
        }

        console.log(`\nStep ${stepIdx+1}/${steps}: ${from.symbol} -> ${to.symbol}`);
        console.log(`  Amount in: ${formatUnits(currentAmount, from.decimals)} ${from.symbol}`);

        if (DRY_RUN) {
          console.log(`  ⚠️ DRY RUN: skipping actual swap`);
          // Для dry‑run всё равно получаем котировку, чтобы обновить currentAmount для следующего шага
          try {
            const quote = await getSwapQuote({
              originAsset: from,
              destinationAsset: to,
              amountIn: currentAmount.toString(),
            });
            if (quote.quote?.amountOut) {
              currentAmount = BigInt(quote.quote.amountOut);
              console.log(`  (dry) Quote: ${formatUnits(BigInt(quote.quote.amountIn), from.decimals)} ${from.symbol} -> ${formatUnits(currentAmount, to.decimals)} ${to.symbol}`);
            }
          } catch (err) {
            console.error(`  Dry-run quote failed: ${err}`);
            routeSuccess = false;
            break;
          }
          continue;
        }

        // Реальный своп
        try {
          const quote = await getSwapQuote({
            originAsset: from,
            destinationAsset: to,
            amountIn: currentAmount.toString(),
          });
          if (!quote.quote?.amountOut) throw new Error('Empty quote');

          console.log(`  Quote: ${formatUnits(BigInt(quote.quote.amountIn), from.decimals)} ${from.symbol} -> ${formatUnits(BigInt(quote.quote.amountOut), to.decimals)} ${to.symbol}`);

          const { walletClient, authIdentifier, authMethod } = await getNearIntentsSigner();
          const result = await submitSwap({
            quote,
            account: walletClient.account,
            authIdentifier,
            authMethod,
          });
          console.log(`  ✅ Swap submitted, tx: ${result.txHash}`);

          // Ожидаем обновления баланса (упрощённо – 10 секунд)
          await new Promise(r => setTimeout(r, 10000));
          currentAmount = BigInt(quote.quote.amountOut);
        } catch (err) {
          console.error(`  ❌ Swap failed: ${err}`);
          routeSuccess = false;
          break;
        }
      }

      // 4. После успешного выполнения удаляем маршрут
      if (routeSuccess) {
        const remaining = routes.filter(r => r.id !== best.id);
        fs.writeFileSync(STORAGE_FILE, JSON.stringify(remaining, null, 2));
        console.log(`✅ Route executed and removed from file`);
      } else {
        console.log(`❌ Route execution failed, keeping route for later retry`);
      }

      await new Promise(r => setTimeout(r, LOOP_INTERVAL_MS));
    } catch (err) {
      console.error('Unexpected error in main loop:', err);
      await new Promise(r => setTimeout(r, LOOP_INTERVAL_MS));
    }
  }
}

// Оставляем оригинальную проверку прямого запуска
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
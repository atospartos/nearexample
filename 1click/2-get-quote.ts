import { fileURLToPath } from 'node:url';
import {
  OneClickService,
  OpenAPI,
  QuoteRequest,
} from '@defuse-protocol/one-click-sdk-typescript';
import 'dotenv/config';
import { NEAR } from 'near-api-js/tokens';

// Example Swap Configuration
const isTest = true; // set to true for quote estimation / testing, false for actual execution
const senderAddress = process.env.SENDER_NEAR_ACCOUNT as string; // Configure in .env
const recipientAddress = 'b817fd571bfb3272bafc2961f92c947d7ed63a4f23758ee23d00d60190440b4b';
const originAsset = '';
const destinationAsset ='';
const amount = NEAR.toUnits('0.5').toString();

// Initialize the API client
OpenAPI.BASE = 'https://1click.chaindefuser.com';

// Configure your JSON Web Token (JWT) required for most endpoints
// Request one here -> https://docs.google.com/forms/d/e/1FAIpQLSdrSrqSkKOMb_a8XhwF0f7N5xZ0Y5CYgyzxiAuoC2g4a2N68g/viewform
// If you don't have a JWT, you can comment out line 28 but you will pay a 0.1% fee on all swaps
OpenAPI.TOKEN = process.env.ONE_CLICK_JWT;

export async function getQuote(
  dry: boolean,
  senderAddress: string,
  recipientAddress: string,
  originAsset: string,
  destinationAsset: string,
  amount: string,
) {
  try {
    const quoteRequest: QuoteRequest = {
      dry,
      swapType: QuoteRequest.swapType.EXACT_INPUT,
      slippageTolerance: 100,
      originAsset,
      depositType: QuoteRequest.depositType.INTENTS,
      destinationAsset,
      amount,
      refundTo: senderAddress,
      refundType: QuoteRequest.refundType.INTENTS,
      recipient: recipientAddress,
      recipientType: QuoteRequest.recipientType.INTENTS,
      deadline: new Date(Date.now() + 3 * 60 * 1000).toISOString(),
      quoteWaitingTimeMs: 3000,
    };

    // Fetch quote from 1-Click API `/quote` endpoint
    const quote = await OneClickService.getQuote(quoteRequest);
    return quote;
  } catch (error) {
    // console.error('Error fetching quote:', error);
    throw error;
  }
}

// Only run if this file is executed directly
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  getQuote(
    isTest,
    senderAddress,
    recipientAddress,
    originAsset,
    destinationAsset,
    amount,
  )
    .then((result) =>
      console.log('\n\nAuthenticated getQuote RESPONSE:', result),
    )
    .catch(console.error);
}
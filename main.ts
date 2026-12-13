// Pump.fun Paper Sprint entry: confirmed early momentum, hard risk exits.
// The grader runs this file as `node /bot/main.ts`. The strategy lives in
// strategy.ts; vendor/makefun-bot.ts is the kit SDK shim, vendored byte for
// byte. Paper money only: no wallet, no key, no network, no real trading.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));

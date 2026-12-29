// The bots live in src/rules/bots.ts so the server can run them as computer players; the simulator uses the same code.
export { gmBot, playerBot, tradeOffer, tradeResponses } from '../src/rules/bots.ts';
export type { BotSkill } from '../src/rules/bots.ts';

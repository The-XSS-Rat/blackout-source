// Inclusive integer dice. Nothing in src/rules imports a node:* module, so the engine bundles
// for the browser: live dice use the Web Crypto API (globalThis.crypto), present in Node and browsers.
export interface Dice {
  int(min: number, max: number): number;
}

const MAX_RANGE = 2 ** 32;

function checkRange(min: number, max: number): number {
  if (!Number.isInteger(min) || !Number.isInteger(max) || min > max || max - min + 1 > MAX_RANGE) {
    throw new Error('dice range');
  }
  return max - min + 1;
}

// mulberry32: small, fast, deterministic PRNG for tests and simulation.
export function seededDice(seed: number): Dice {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int(min: number, max: number): number {
      const range = checkRange(min, max);
      return min + Math.floor(next() * range);
    },
  };
}

// Cryptographically strong dice for live games.
export function cryptoDice(): Dice {
  return {
    int(min: number, max: number): number {
      const range = checkRange(min, max);
      // Rejection sampling: drop draws from the uneven tail so every value is equally likely.
      const limit = MAX_RANGE - (MAX_RANGE % range);
      const buf = new Uint32Array(1);
      for (;;) {
        globalThis.crypto.getRandomValues(buf);
        const v = buf[0]!;
        if (v < limit) return min + (v % range);
      }
    },
  };
}

// Fisher-Yates shuffle. Returns a new array; the input is not mutated.
export function shuffle<T>(items: readonly T[], dice: Dice): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = dice.int(0, i);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

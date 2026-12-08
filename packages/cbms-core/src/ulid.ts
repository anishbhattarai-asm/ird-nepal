const ENCODING = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TIME_LEN = 10;
const RANDOM_LEN = 16;

function encodeTime(ms: number): string {
  let out = '';
  for (let i = 0; i < TIME_LEN; i++) {
    out = ENCODING[ms % 32]! + out;
    ms = Math.floor(ms / 32);
  }
  return out;
}

function randomPart(): number[] {
  const bytes = new Uint8Array(RANDOM_LEN);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b % 32);
}

/** Adds one to a base-32 digit array. Returns false on overflow. */
function increment(digits: number[]): boolean {
  for (let i = digits.length - 1; i >= 0; i--) {
    if (digits[i]! < 31) {
      digits[i]!++;
      return true;
    }
    digits[i] = 0;
  }
  return false;
}

/**
 * Returns a ULID generator. IDs from one generator strictly increase, even within the same
 * millisecond or if the clock steps back, so sorting by id gives issue order.
 */
export function createUlid(clock: () => number = Date.now): () => string {
  let lastTime = -1;
  let lastRandom: number[] = [];
  return () => {
    let time = clock();
    if (time <= lastTime) {
      time = lastTime;
      if (!increment(lastRandom)) {
        time = lastTime + 1;
        lastRandom = randomPart();
      }
    } else {
      lastRandom = randomPart();
    }
    lastTime = time;
    return encodeTime(time) + lastRandom.map((d) => ENCODING[d]).join('');
  };
}

export const ulid: () => string = createUlid();

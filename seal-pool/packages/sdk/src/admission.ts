import { sha256 } from "@noble/hashes/sha2.js";
import {
  bytesToHex,
  concatBytes,
  randomBytes,
  utf8ToBytes,
} from "@noble/hashes/utils.js";

export interface AdmissionChallenge {
  token: string;
  difficulty: number;
  expiresAt: number;
}
/** The bytes the relayer hashes: a text body's UTF-8, or a binary body as it is. */
const bodyBytes = (body: string | Uint8Array) =>
  typeof body === "string" ? utf8ToBytes(body) : body;

export function admissionDigest(
  token: string,
  path: string,
  body: string | Uint8Array,
  nonce: string,
): Uint8Array {
  return sha256(
    concatBytes(
      utf8ToBytes(`seal.admission:${token}:${path}:`),
      sha256(bodyBytes(body)),
      utf8ToBytes(`:${nonce}`),
    ),
  );
}
export function satisfiesWork(digest: Uint8Array, bits: number): boolean {
  for (let i = 0; i < bits; ++i)
    if (digest[i >> 3] & (128 >> (i & 7))) return false;
  return true;
}
function checkActive(signal?: AbortSignal | null, challenge?: AdmissionChallenge) {
  signal?.throwIfAborted();
  if (challenge && Date.now() >= challenge.expiresAt * 1000)
    throw new Error("Admission challenge expired. Retry with a new challenge.");
}

export async function solveAdmission(
  challenge: AdmissionChallenge,
  path: string,
  body: string | Uint8Array,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  if (
    !/^\d{1,12}\.[a-f0-9]{64}$/.test(challenge.token) ||
    !Number.isInteger(challenge.difficulty) ||
    challenge.difficulty < 1 ||
    challenge.difficulty > 25 ||
    !Number.isSafeInteger(challenge.expiresAt) ||
    challenge.expiresAt * 1000 <= Date.now()
  )
    throw new Error("Invalid or excessive admission challenge");
  const prefix = sha256
    .create()
    .update(
      concatBytes(
        utf8ToBytes(`seal.admission:${challenge.token}:${path}:`),
        sha256(bodyBytes(body)),
      ),
    );
  const salt = bytesToHex(randomBytes(8));
  for (let i = 0; i < 2 ** 28; ++i) {
    const nonce = `${salt}${i.toString(16).padStart(8, "0")}`;
    if (
      satisfiesWork(
        prefix
          .clone()
          .update(utf8ToBytes(`:${nonce}`))
          .digest(),
        challenge.difficulty,
      )
    ) {
      checkActive(signal, challenge);
      return `${challenge.token}:${nonce}`;
    }
    if (i % 2048 === 0) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      // A background tab may resume well after the challenge expired.
      checkActive(signal, challenge);
    }
  }
  throw new Error("Admission work limit reached");
}

/**
 * The last challenge each relayer handed out, by the `request` it came through. Its token is the
 * relayer's for a five-minute epoch, the same for every client, and it stays good for the epoch
 * after: work for the next write is done on it before sending, which saves the round trip that
 * would fetch a fresh one. A stale or harder challenge just gets a 428, answered as before.
 */
const challenges = new WeakMap<typeof fetch, Map<string, AdmissionChallenge>>();
/** A cached challenge is used only while it has this long left: solving and sending take time. */
const CHALLENGE_MARGIN_MS = 20_000;

function remember(request: typeof fetch, origin: string, challenge: unknown) {
  const c = challenge as AdmissionChallenge;
  if (
    !c ||
    typeof c.token !== "string" ||
    !Number.isInteger(c.difficulty) ||
    !Number.isSafeInteger(c.expiresAt)
  )
    return;
  let known = challenges.get(request);
  if (!known) challenges.set(request, (known = new Map()));
  if (known.size >= 32) known.clear();
  known.set(origin, {
    token: c.token,
    difficulty: c.difficulty,
    expiresAt: c.expiresAt,
  });
}

/** Retry only explicit pre-admission challenges. Never automatically resubmit after an uncertain broadcast. */
export async function admittedFetch(
  request: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<Response> {
  // A custom transport can ignore the signal. Check it before every send,
  // including a retry after awaiting admission work.
  const send = (options = init, challenge?: AdmissionChallenge) => {
    checkActive(options.signal, challenge);
    return request(url, options);
  };
  const body = init.body;
  if (typeof body !== "string" && !(body instanceof Uint8Array))
    return send();
  const { origin, pathname } = new URL(url);
  const cached = challenges.get(request)?.get(origin);
  let response: Response | undefined;
  if (
    cached &&
    cached.expiresAt * 1000 - CHALLENGE_MARGIN_MS > Date.now() &&
    !new Headers(init.headers).has("x-seal-work")
  ) {
    let work: string | undefined;
    try {
      work = await solveAdmission(
        cached,
        pathname,
        body,
        init.signal ?? undefined,
      );
    } catch {
      init.signal?.throwIfAborted();
      // An unusable challenge: forget it and ask for a fresh one.
      challenges.get(request)?.delete(origin);
    }
    if (work) {
      const headers = new Headers(init.headers);
      headers.set("x-seal-work", work);
      response = await send({ ...init, headers }, cached);
    }
  }
  response ??= await send();
  if (response.status !== 428) return response;
  // A 428 that isn't the relayer's challenge (a proxy page, a cut-off body) is returned as it is.
  const payload = await response
    .clone()
    .json()
    .catch(() => undefined);
  if (!payload?.admission) return response;
  remember(request, origin, payload.admission);
  const headers = new Headers(init.headers);
  headers.set(
    "x-seal-work",
    await solveAdmission(
      payload.admission,
      pathname,
      body,
      init.signal ?? undefined,
    ),
  );
  return send({ ...init, headers }, payload.admission);
}

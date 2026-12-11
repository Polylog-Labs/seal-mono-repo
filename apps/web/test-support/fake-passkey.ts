import { vi } from "vitest";

/**
 * A platform authenticator for unit tests: WebAuthn create/get with the PRF extension, computed
 * as HMAC-SHA256 of a per-passkey secret over the salt, as CTAP hmac-secret does in spirit.
 * Stubs window, location, isSecureContext, PublicKeyCredential and navigator.credentials.
 */
export function fakePasskeys(
  options: {
    prf?: boolean;
    prfAtCreate?: boolean;
    silent?: boolean;
    hostname?: string;
  } = {},
) {
  const {
    prf = true,
    prfAtCreate = false,
    silent = false,
    hostname = "app.example",
  } = options;
  const secrets = new Map<string, Uint8Array>();
  const state = {
    /** The next prompt is closed by the person. */
    cancelNext: false,
    created: 0,
    asserted: 0,
    forgotten: [] as string[],
    secrets,
  };
  const encode = (bytes: Uint8Array) =>
    btoa(String.fromCharCode(...bytes))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/, "");
  async function evaluate(id: string, salt: BufferSource) {
    const key = await crypto.subtle.importKey(
      "raw",
      new Uint8Array(secrets.get(id)!),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    return crypto.subtle.sign("HMAC", key, salt);
  }
  function credential(rawId: Uint8Array, results: object) {
    return {
      type: "public-key",
      id: encode(rawId),
      rawId: rawId.slice().buffer,
      getClientExtensionResults: () => results,
    };
  }
  const cancelled = () => {
    state.cancelNext = false;
    return new DOMException("The operation was cancelled.", "NotAllowedError");
  };
  const credentials = {
    async create({ publicKey }: CredentialCreationOptions) {
      if (state.cancelNext) throw cancelled();
      if (publicKey!.rp.id !== hostname)
        throw new DOMException("Wrong RP ID", "SecurityError");
      state.created++;
      const rawId = crypto.getRandomValues(new Uint8Array(16));
      secrets.set(encode(rawId), crypto.getRandomValues(new Uint8Array(32)));
      const salt = (
        publicKey!.extensions as { prf?: { eval?: { first: BufferSource } } }
      ).prf?.eval?.first;
      // Without PRF, a browser says `enabled: false`, or (`silent`) nothing at all.
      const results = !prf
        ? silent
          ? {}
          : { prf: { enabled: false } }
        : prfAtCreate && salt
          ? {
              prf: {
                enabled: true,
                results: { first: await evaluate(encode(rawId), salt) },
              },
            }
          : { prf: { enabled: true } };
      return credential(rawId, results);
    },
    async get({ publicKey }: CredentialRequestOptions) {
      if (state.cancelNext) throw cancelled();
      if (publicKey!.rpId !== hostname)
        throw new DOMException("Wrong RP ID", "SecurityError");
      const allowed = publicKey!.allowCredentials?.[0];
      const rawId = new Uint8Array(allowed!.id as ArrayBuffer);
      const id = encode(rawId);
      if (!secrets.has(id)) throw cancelled();
      state.asserted++;
      const salt = (
        publicKey!.extensions as { prf?: { eval?: { first: BufferSource } } }
      ).prf?.eval?.first;
      return credential(
        rawId,
        prf && salt
          ? { prf: { results: { first: await evaluate(id, salt) } } }
          : {},
      );
    },
  };
  const page = new EventTarget() as EventTarget & {
    top: unknown;
    self: unknown;
  };
  page.top = page;
  page.self = page;
  vi.stubGlobal("window", page);
  vi.stubGlobal("location", { hostname, origin: `https://${hostname}` });
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal(
    "PublicKeyCredential",
    class {
      static isUserVerifyingPlatformAuthenticatorAvailable = async () => true;
      static getClientCapabilities = async () => ({
        "extension:prf": prf,
        userVerifyingPlatformAuthenticator: true,
      });
      static signalUnknownCredential = async ({
        credentialId,
      }: {
        credentialId: string;
      }) => {
        state.forgotten.push(credentialId);
        secrets.delete(credentialId);
      };
    },
  );
  const current = (globalThis as { navigator?: object }).navigator ?? {};
  vi.stubGlobal(
    "navigator",
    Object.create(current, {
      credentials: { value: credentials },
      userAgent: { value: "test" },
    }),
  );
  return state;
}

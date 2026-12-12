// WebCrypto only (Node >= 22 and workerd). No node: imports.
const encoder = new TextEncoder();
export const utf8 = (s) => encoder.encode(s);
export function b64u(bytes) {
    let s = "";
    for (const byte of bytes)
        s += String.fromCharCode(byte);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function fromB64u(text) {
    if (!/^[A-Za-z0-9_-]*$/.test(text))
        throw new Error("base64url");
    const s = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4));
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++)
        out[i] = s.charCodeAt(i);
    return out;
}
export const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));
export async function sha256(data) {
    return new Uint8Array(await crypto.subtle.digest("SHA-256", data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)));
}

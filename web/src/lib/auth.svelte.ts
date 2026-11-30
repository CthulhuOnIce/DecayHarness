/** Set when the server answers 401: the UI then asks for the access token. */
export const auth = $state({ needed: false });

/** Hands the token to the server, which stores it in a cookie and redirects back here. */
export function signIn(token: string) {
  const url = new URL(location.href);
  url.searchParams.set("token", token.trim());
  location.href = url.pathname + url.search;
}

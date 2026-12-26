/**
 * Security headers of every API response on onprem.
 *
 * On AWS, CloudFront adds the same values (`cdk/lib/subsystems/web-response-headers.ts`). An
 * Ingress controller does not add them in a portable way, so the API process does.
 */
const API_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'X-XSS-Protection': '0',
}

/**
 * Adds the security headers to a response, replacing any value the application set.
 *
 * @param response - Application response.
 * @returns A response with the same status, body, and other headers.
 */
export function withApiSecurityHeaders(response: Response): Response {
  // The headers of a fetched response are read-only, so the response is copied.
  const secured = new Response(response.body, response)
  for (const [name, value] of Object.entries(API_SECURITY_HEADERS)) secured.headers.set(name, value)
  return secured
}

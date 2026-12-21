// Bridges the old Netlify function signature ({ statusCode, headers, body })
// to a Cloudflare Pages Function Response, so handler bodies stay unchanged.

export async function buildEvent(request, url) {
  const query = {};
  for (const [key, value] of url.searchParams) {
    if (query[key] === undefined) query[key] = value;
    else if (Array.isArray(query[key])) query[key].push(value);
    else query[key] = [query[key], value];
  }

  const headers = {};
  for (const [key, value] of request.headers) headers[key] = value;

  let body = null;
  // Multipart uploads (admin-news image upload) must keep the raw request
  // stream intact for request.formData() in the handler; reading it as
  // text here would consume the body and break the upload.
  const contentType = request.headers.get("content-type") || "";
  if (request.method !== "GET" && request.method !== "HEAD" &&
      !contentType.includes("multipart/form-data")) {
    body = await request.text();
  }

  return {
    httpMethod: request.method,
    headers,
    queryStringParameters: query,
    body,
    isBase64Encoded: false,
    path: url.pathname,
    rawUrl: url.toString(),
  };
}

export function toResponse(result) {
  if (result instanceof Response) return result;

  const statusCode = result && result.statusCode ? result.statusCode : 200;
  const headers = new Headers();
  if (result && result.headers) {
    for (const [key, value] of Object.entries(result.headers)) {
      if (value !== undefined && value !== null) headers.set(key, String(value));
    }
  }

  let payload = null;
  if (result && result.body !== undefined && result.body !== null) {
    if (result.isBase64Encoded) {
      const binary = atob(result.body);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      payload = bytes;
    } else {
      payload = result.body;
    }
  }

  return new Response(payload, { status: statusCode, headers });
}

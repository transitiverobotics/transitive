# Transitive Robotics Proxy

A reverse proxy that also terminates https.

## Setup

Requires `node` to be allowed to open ports below 1024:
```
sudo setcap 'cap_net_bind_service=+ep' `which node`
```

## Optional client certificates (mTLS)

In production the proxy will accept an optional client certificate from callers.
If a caller presents a certificate signed by the CA in `certs/ca.crt`, the
certificate subject is validated and forwarded to the backend service in the
`x-client-cert-subject` header (e.g. `/CN=client-user/O=Transitive/C=US`).

- Client certificates are **optional**: requests without one, or with one that
  fails validation, are served normally, just without the header.
- Any `x-client-cert-subject` header supplied by the client is stripped first,
  so it cannot be spoofed.
- `certs/ca.key` is the CA's private key and is not used by the proxy.
- If `certs/ca.crt` is missing or invalid, validation is skipped and a warning
  is logged. This only applies in production (HTTPS); dev mode is plain HTTP.

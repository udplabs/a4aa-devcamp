// Tests must never talk to Auth0 or FGA. Scrub anything a developer's
// shell or .env could leak in so "live" code paths can't be hit by accident.
for (const key of Object.keys(process.env)) {
  if (/^(AUTH0_|FGA_|DEMO_API_|MCP_SERVER_|ACME_|VAULT_|DEMO_USER_|VITE_AUTH0_)/.test(key)) {
    delete process.env[key];
  }
}
